"""Phân tích taint liên hàm qua tóm tắt có phiên bản, bảo toàn `exclusions` và ghi nhận `gaps` (G028 F01)."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.taint.cfg import (
    CallExpr,
    FunctionUnit,
    load_project_file_text,
    normalize_rel_path,
    parse_file_functions,
)
from nexgraph_engine.analysis.taint.intra import (
    BindingTaint,
    TaintOrigin,
    TaintSpec,
    WhatIfCallback,
    _dedup_dicts,
    _dedup_origins,
    _make_step,
    _step_sig,
    analyze_function_intra,
    make_path_id,
)
from nexgraph_engine.storage.store.graph_store import GraphStore


@dataclass
class ParamSinkFlow:
    """Đường truyền từ tham số hình thức tới sink bên trong thân hàm được tóm tắt."""

    param_index: int
    param_prop: tuple[str, ...]
    sink_line: int
    sink_file: str
    sink_symbol: str
    steps: tuple[dict[str, Any], ...]
    sanitizers_hit: tuple[str, ...]
    exclusions_preserved: tuple[str, ...]
    branch_reason: str | None


@dataclass
class FunctionSummary:
    """Tóm tắt hàm có phiên bản phục vụ lan truyền liên hàm có ngân sách."""

    unit: FunctionUnit
    summary_version: str
    return_taint: BindingTaint
    param_cleared_fields: dict[int, frozenset[tuple[str, ...]]]
    param_sink_flows: tuple[ParamSinkFlow, ...]
    internal_paths: tuple[dict[str, Any], ...]
    gaps: tuple[dict[str, Any], ...]
    budget_exhausted: bool


def _parse_spec(
    store: GraphStore | None,
    sources: list[str] | str,
    sinks: list[str] | str,
    sanitizers: list[str] | str | None,
    source_policy: SourcePolicy | None,
) -> TaintSpec:
    def norm_items(raw: list[str] | str | None) -> list[str]:
        if raw is None:
            return []
        if isinstance(raw, str):
            return [p.strip() for p in raw.split(",") if p.strip()]
        return [str(p).strip() for p in raw if str(p).strip()]

    src_list = norm_items(sources)
    snk_list = norm_items(sinks)
    san_list = norm_items(sanitizers)
    if not src_list:
        raise ValueError("Cần ít nhất một nguồn (sources)")
    if not snk_list:
        raise ValueError("Cần ít nhất một đích (sinks)")

    def resolve_items(items: list[str]) -> tuple[frozenset[str], frozenset[tuple[str, int]]]:
        names: set[str] = set()
        locs: set[tuple[str, int]] = set()
        for item in items:
            if ":" in item and "#" not in item:
                parts = item.rsplit(":", 1)
                if parts[1].isdigit():
                    rel = normalize_rel_path(parts[0])
                    if source_policy is not None and not source_policy.allows(rel):
                        raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {rel}")
                    locs.add((rel, int(parts[1])))
                    continue
            if store is not None and ("::" in item or "#" in item):
                node = store.get_node(item)
                if node is not None:
                    if source_policy is not None and node.file and not source_policy.allows(node.file):
                        raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {node.file}")
                    if node.file and node.line_start:
                        locs.add((node.file, node.line_start))
                    names.add(node.label)
                    continue
            names.add(item)
        return frozenset(names), frozenset(locs)

    src_names, src_locs = resolve_items(src_list)
    snk_names, snk_locs = resolve_items(snk_list)
    san_names, san_locs = resolve_items(san_list)
    return TaintSpec(
        sources=src_names,
        sinks=snk_names,
        sanitizers=san_names,
        source_locations=src_locs,
        sink_locations=snk_locs,
        sanitizer_locations=san_locs,
    )


def _parse_entry_target(
    store: GraphStore | None,
    entry: str | None,
    source_policy: SourcePolicy | None,
) -> tuple[str | None, str | None]:
    if not entry:
        return None, None
    if store is not None and ("::" in entry or "#" in entry):
        node = store.get_node(entry)
        if node is not None:
            if node.file and source_policy is not None and not source_policy.allows(node.file):
                raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {node.file}")
            return node.file, node.label
    if ":" in entry:
        fpart, _, lpart = entry.partition(":")
        return normalize_rel_path(fpart), (None if lpart.isdigit() else lpart)
    if entry.endswith((".ts", ".tsx", ".js", ".jsx", ".py")):
        return normalize_rel_path(entry), None
    return None, entry


def _collect_project_files(
    store: GraphStore | None,
    root: Path,
    *,
    scope: str,
    files: list[str] | None,
    entry: str | None,
    source_policy: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
) -> tuple[list[str], str | None]:
    entry_file, entry_fn = _parse_entry_target(store, entry, source_policy)

    if files is not None:
        selected: list[str] = []
        for f in files:
            norm = normalize_rel_path(f)
            if source_policy is not None and not source_policy.allows(norm):
                raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {norm}")
            selected.append(norm)
        return sorted(dict.fromkeys(selected)), entry_fn

    if scope == "file" and entry_file is not None:
        if source_policy is not None and not source_policy.allows(entry_file):
            raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {entry_file}")
        return [entry_file], entry_fn

    discovered: set[str] = set()
    if store is not None:
        discovered.update(rel for rel in store.file_records() if source_policy is None or source_policy.allows(rel))
    if text_overrides:
        for rel in text_overrides:
            norm = normalize_rel_path(rel)
            if source_policy is None or source_policy.allows(norm):
                discovered.add(norm)
    if not discovered and root.is_dir():
        for ext in ("*.ts", "*.tsx", "*.js", "*.jsx", "*.py"):
            for p in root.rglob(ext):
                if p.is_symlink():
                    continue
                rel = p.relative_to(root).as_posix()
                if source_policy is None or source_policy.allows(rel):
                    discovered.add(rel)
                if len(discovered) >= 200:
                    break
    return sorted(discovered), entry_fn


def _summary_version(unit: FunctionUnit, code: str) -> str:
    digest = hashlib.sha256(code.encode("utf-8", errors="replace")).hexdigest()[:12]
    return f"{unit.qualified_name}@{digest}:v1"


def _instantiate_origin_with_arg(
    callee_orig: TaintOrigin,
    caller_orig: TaintOrigin,
    call: CallExpr,
    caller_file: str,
    callee_unit: FunctionUnit,
) -> TaintOrigin:
    p_idx = callee_orig.param_index
    bname = (
        callee_unit.params[p_idx].name
        if p_idx is not None and p_idx < len(callee_unit.params)
        else callee_orig.symbol
    )
    pass_step = _make_step(
        kind="param_pass",
        file=caller_file,
        line=call.line,
        col=call.col,
        binding_name=bname,
        reason=f"Truyền vào `{callee_unit.qualified_name}`",
    )
    combined_steps = (*caller_orig.steps, pass_step, *callee_orig.steps)
    combined_san = tuple(dict.fromkeys((*caller_orig.sanitizers_hit, *callee_orig.sanitizers_hit)))
    branch_r = caller_orig.branch_reason
    if callee_orig.branch_reason:
        branch_r = f"{branch_r} && {callee_orig.branch_reason}" if branch_r else callee_orig.branch_reason
    return TaintOrigin(
        source_file=caller_orig.source_file,
        source_line=caller_orig.source_line,
        symbol=caller_orig.symbol,
        steps=combined_steps,
        param_index=caller_orig.param_index,
        param_prop=caller_orig.param_prop,
        branch_reason=branch_r,
        sanitizers_hit=combined_san,
    )


def _instantiate_binding_taint(
    callee_ret: BindingTaint,
    arg_states: list[BindingTaint],
    call: CallExpr,
    caller_file: str,
    callee_unit: FunctionUnit,
) -> BindingTaint:
    whole_origins: list[TaintOrigin] = []
    tainted_fields: dict[tuple[str, ...], tuple[TaintOrigin, ...]] = {}
    preserved_excl: set[tuple[str, ...]] = set(callee_ret.exclusions)
    gaps: list[dict[str, Any]] = list(callee_ret.unknown_gaps)

    def map_origin(orig: TaintOrigin) -> tuple[list[TaintOrigin], set[tuple[str, ...]]]:
        if orig.param_index is None:
            return [orig], set()
        if orig.param_index >= len(arg_states):
            return [], set()
        arg_st = arg_states[orig.param_index]
        sub_taint, _ = arg_st.read_path(orig.param_prop)
        mapped: list[TaintOrigin] = [
            _instantiate_origin_with_arg(orig, co, call, caller_file, callee_unit)
            for co in sub_taint.whole_origins
        ]
        for _fp, forigs in sub_taint.tainted_fields.items():
            for co in forigs:
                mapped.append(_instantiate_origin_with_arg(orig, co, call, caller_file, callee_unit))
        return mapped, set(arg_st.exclusions)

    for o in callee_ret.whole_origins:
        mapped_o, arg_excl = map_origin(o)
        whole_origins.extend(mapped_o)
        preserved_excl.update(arg_excl)
        if o.param_index is not None and o.param_index < len(arg_states):
            arg_st = arg_states[o.param_index]
            for fp, forigs in arg_st.tainted_fields.items():
                if not callee_ret.is_path_excluded(fp):
                    inst = [_instantiate_origin_with_arg(o, co, call, caller_file, callee_unit) for co in forigs]
                    tainted_fields[fp] = _dedup_origins([*tainted_fields.get(fp, ()), *inst])

    for fp, origs in callee_ret.tainted_fields.items():
        field_mapped: list[TaintOrigin] = []
        for o in origs:
            mapped_o, arg_excl = map_origin(o)
            field_mapped.extend(mapped_o)
            preserved_excl.update(arg_excl)
        if field_mapped:
            tainted_fields[fp] = _dedup_origins(field_mapped)

    for ep in list(preserved_excl):
        if ep in tainted_fields:
            preserved_excl.discard(ep)

    return BindingTaint(
        whole_origins=_dedup_origins(whole_origins),
        tainted_fields=tainted_fields,
        exclusions=frozenset(preserved_excl),
        clean_steps=dict(callee_ret.clean_steps),
        unknown_gaps=_dedup_dicts(gaps),
    )


def _apply_param_mutations(
    call: CallExpr,
    env: dict[str, BindingTaint],
    param_cleared: dict[int, frozenset[tuple[str, ...]]],
) -> None:
    for idx, arg_expr in enumerate(call.args):
        if arg_expr.var is None or arg_expr.var.property_path:
            continue
        cleared = param_cleared.get(idx)
        if not cleared:
            continue
        cur_arg = env.get(arg_expr.var.binding_id, BindingTaint())
        env[arg_expr.var.binding_id] = replace(
            cur_arg,
            exclusions=cur_arg.exclusions | cleared,
            tainted_fields={k: v for k, v in cur_arg.tainted_fields.items() if k not in cleared},
        )


def _split_param_vs_internal_paths(
    unit: FunctionUnit,
    paths: list[dict[str, Any]],
    inter_sink_flows: list[ParamSinkFlow],
) -> tuple[list[dict[str, Any]], list[ParamSinkFlow]]:
    internal_paths: list[dict[str, Any]] = []
    param_sinks: list[ParamSinkFlow] = list(inter_sink_flows)
    for path_item in paths:
        first_step = path_item["steps"][0] if path_item["steps"] else {}
        if first_step.get("kind") == "definition" and str(first_step.get("reason", "")).startswith("Tham số "):
            p_idx = next(
                (idx for idx, prm in enumerate(unit.params) if prm.name == first_step.get("binding_name")),
                None,
            )
            if p_idx is not None:
                prop_p: tuple[str, ...] = ()
                for st in path_item["steps"]:
                    if st.get("kind") == "property_access" and st.get("binding_name") == first_step.get("binding_name"):
                        prop_p = tuple(st.get("property_path") or ())
                        break
                param_sinks.append(
                    ParamSinkFlow(
                        param_index=p_idx,
                        param_prop=prop_p,
                        sink_line=path_item["sink_line"],
                        sink_file=unit.file,
                        sink_symbol=unit.qualified_name,
                        steps=tuple(path_item["steps"]),
                        sanitizers_hit=tuple(path_item["sanitizers_hit"]),
                        exclusions_preserved=tuple(path_item["exclusions_preserved"]),
                        branch_reason=path_item.get("branch_reason"),
                    )
                )
                continue
        internal_paths.append(path_item)
    return internal_paths, param_sinks


def _collect_inter_sink_for_call(
    caller_unit: FunctionUnit,
    target_unit: FunctionUnit,
    call: CallExpr,
    arg_states: list[BindingTaint],
    param_sink_flows: tuple[ParamSinkFlow, ...],
    collected_paths: dict[str, dict[str, Any]],
) -> None:
    for ps in param_sink_flows:
        if ps.param_index >= len(arg_states):
            continue
        arg_expr = call.args[ps.param_index]
        arg_name = arg_expr.var.name if arg_expr.var is not None else ""
        sub_arg, caller_excl = arg_states[ps.param_index].read_path(ps.param_prop, arg_name)
        all_caller_origs = list(sub_arg.whole_origins)
        for forigs in sub_arg.tainted_fields.values():
            all_caller_origs.extend(forigs)
        for co in _dedup_origins(all_caller_origs):
            if co.param_index is not None:
                continue
            bname = target_unit.params[ps.param_index].name if ps.param_index < len(target_unit.params) else arg_name
            pass_step = _make_step(
                kind="param_pass",
                file=caller_unit.file,
                line=call.line,
                col=call.col,
                binding_name=bname,
                reason=f"Truyền vào `{target_unit.qualified_name}`",
                branch_condition=co.branch_reason,
            )
            merged_steps = [dict(s) for s in co.steps]
            merged_steps.append(pass_step)
            for cs in ps.steps[1:]:
                cs_copy = dict(cs)
                if not merged_steps or _step_sig(merged_steps[-1]) != _step_sig(cs_copy):
                    merged_steps.append(cs_copy)
            for idx, st in enumerate(merged_steps, start=1):
                st["order"] = idx
            excl_all = sorted(set(caller_excl) | set(ps.exclusions_preserved))
            branch_r = co.branch_reason
            if ps.branch_reason:
                branch_r = f"{branch_r} && {ps.branch_reason}" if branch_r else ps.branch_reason
            pid = make_path_id(ps.sink_file, co.source_line, ps.sink_line, merged_steps, branch_r)
            collected_paths[pid] = {
                "id": pid,
                "source_line": co.source_line,
                "sink_line": ps.sink_line,
                "steps": merged_steps,
                "sanitizers_hit": list(dict.fromkeys((*co.sanitizers_hit, *ps.sanitizers_hit))),
                "exclusions_preserved": excl_all,
                "reaches_sink": True,
                "branch_reason": branch_r,
            }


def _collect_nested_param_sinks(
    caller_unit: FunctionUnit,
    target_unit: FunctionUnit,
    call: CallExpr,
    arg_states: list[BindingTaint],
    param_sink_flows: tuple[ParamSinkFlow, ...],
    out_flows: list[ParamSinkFlow],
) -> None:
    for ps in param_sink_flows:
        if ps.param_index >= len(arg_states):
            continue
        sub_arg, _ = arg_states[ps.param_index].read_path(ps.param_prop)
        for orig in sub_arg.whole_origins:
            if orig.param_index is None:
                continue
            combined = _instantiate_origin_with_arg(
                TaintOrigin(
                    ps.sink_file,
                    ps.sink_line,
                    ps.sink_symbol,
                    ps.steps,
                    param_index=ps.param_index,
                    param_prop=ps.param_prop,
                    branch_reason=ps.branch_reason,
                    sanitizers_hit=ps.sanitizers_hit,
                ),
                orig,
                call,
                caller_unit.file,
                target_unit,
            )
            out_flows.append(
                ParamSinkFlow(
                    param_index=orig.param_index,
                    param_prop=orig.param_prop,
                    sink_line=ps.sink_line,
                    sink_file=ps.sink_file,
                    sink_symbol=ps.sink_symbol,
                    steps=combined.steps,
                    sanitizers_hit=combined.sanitizers_hit,
                    exclusions_preserved=ps.exclusions_preserved,
                    branch_reason=combined.branch_reason,
                )
            )


class _InterProceduralRunner:
    """Bộ điều phối dựng tóm tắt hàm và truy vết liên hàm có kiểm soát ngân sách."""

    def __init__(
        self,
        all_units: list[FunctionUnit],
        file_texts: dict[str, str],
        spec: TaintSpec,
        *,
        max_depth: int,
        max_iterations: int,
        what_if_callback: WhatIfCallback | None,
    ) -> None:
        self.file_texts = file_texts
        self.spec = spec
        self.max_depth = max_depth
        self.max_iterations = max_iterations
        self.what_if_callback = what_if_callback
        self.summary_cache: dict[tuple[str, str], FunctionSummary] = {}
        self.units_by_qname: dict[str, list[FunctionUnit]] = {}
        self.units_by_name: dict[str, list[FunctionUnit]] = {}
        for u in all_units:
            if u.name == "<module>":
                continue
            self.units_by_qname.setdefault(u.qualified_name, []).append(u)
            self.units_by_name.setdefault(u.name, []).append(u)

    def resolve_callee(self, call: CallExpr, caller_file: str) -> FunctionUnit | None:
        for cand_list in (self.units_by_qname.get(call.full_name), self.units_by_name.get(call.callee_name)):
            if not cand_list:
                continue
            same_file = [u for u in cand_list if u.file == caller_file]
            return same_file[0] if same_file else cand_list[0]
        return None

    def get_summary(self, unit: FunctionUnit, depth: int, call_stack: frozenset[tuple[str, str]]) -> FunctionSummary:
        ukey = (unit.file, unit.qualified_name)
        if ukey in self.summary_cache:
            return self.summary_cache[ukey]

        param_seeds: dict[int, BindingTaint] = {}
        for idx, p in enumerate(unit.params):
            p_step = _make_step(
                kind="definition",
                file=unit.file,
                line=p.line,
                col=p.col,
                binding_name=p.name,
                reason=f"Tham số `{p.name}` của `{unit.qualified_name}`",
            )
            param_seeds[idx] = BindingTaint(
                whole_origins=(TaintOrigin(unit.file, p.line, p.name, (p_step,), param_index=idx),)
            )

        local_gaps: list[dict[str, Any]] = []
        inter_sink_flows: list[ParamSinkFlow] = []
        budget_hit = False

        def sum_cb(
            call: CallExpr,
            arg_states: list[BindingTaint],
            env: dict[str, BindingTaint],
            collect_mode: bool,
        ) -> tuple[BindingTaint, bool] | None:
            nonlocal budget_hit
            target = self.resolve_callee(call, unit.file)
            if target is None:
                return None
            tkey = (target.file, target.qualified_name)
            if depth >= self.max_depth or tkey in call_stack:
                budget_hit = True
                gap = {
                    "kind": "budget_exhausted",
                    "file": unit.file,
                    "line": call.line,
                    "symbol": target.qualified_name,
                    "detail": f"Dừng mở rộng đệ quy tại `{target.qualified_name}` (độ sâu {depth}/{self.max_depth}).",
                }
                if collect_mode:
                    local_gaps.append(gap)
                return BindingTaint(unknown_gaps=(gap,)), True

            sub_sum = self.get_summary(target, depth + 1, call_stack | {tkey})
            _apply_param_mutations(call, env, sub_sum.param_cleared_fields)
            any_arg_tainted = any(a.is_any_tainted or a.unknown_gaps for a in arg_states)
            if collect_mode:
                for g in sub_sum.gaps:
                    if g.get("kind") != "out_of_model_call" or any_arg_tainted or sub_sum.internal_paths:
                        local_gaps.append(g)
                _collect_nested_param_sinks(unit, target, call, arg_states, sub_sum.param_sink_flows, inter_sink_flows)
            ret_bt = _instantiate_binding_taint(sub_sum.return_taint, arg_states, call, unit.file, target)
            return ret_bt, True

        res = analyze_function_intra(
            unit,
            self.spec,
            initial_param_taints=param_seeds,
            max_iterations=self.max_iterations,
            summary_callback=sum_cb,
            what_if_callback=self.what_if_callback,
        )
        internal_paths, param_sinks = _split_param_vs_internal_paths(unit, res.paths, inter_sink_flows)
        param_cleared = {idx: bt.exclusions for idx, bt in res.exit_param_taints.items() if bt.exclusions}
        summary = FunctionSummary(
            unit=unit,
            summary_version=_summary_version(unit, self.file_texts.get(unit.file, "")),
            return_taint=res.return_taint,
            param_cleared_fields=param_cleared,
            param_sink_flows=tuple(param_sinks),
            internal_paths=tuple(internal_paths),
            gaps=tuple(_dedup_dicts((*res.gaps, *local_gaps))),
            budget_exhausted=res.budget_exhausted or budget_hit,
        )
        self.summary_cache[ukey] = summary
        return summary

    def run_unit_root(
        self,
        unit: FunctionUnit,
        collected_paths: dict[str, dict[str, Any]],
        collected_gaps: list[dict[str, Any]],
    ) -> bool:
        any_budget = False
        root_key = (unit.file, unit.qualified_name)

        def root_cb(
            call: CallExpr,
            arg_states: list[BindingTaint],
            env: dict[str, BindingTaint],
            collect_mode: bool,
        ) -> tuple[BindingTaint, bool] | None:
            nonlocal any_budget
            target = self.resolve_callee(call, unit.file)
            if target is None:
                return None
            tkey = (target.file, target.qualified_name)
            if tkey == root_key or self.max_depth < 1:
                any_budget = True
                gap = {
                    "kind": "budget_exhausted",
                    "file": unit.file,
                    "line": call.line,
                    "symbol": target.qualified_name,
                    "detail": f"Dừng mở rộng đệ quy tại `{target.qualified_name}`.",
                }
                if collect_mode:
                    collected_gaps.append(gap)
                return BindingTaint(unknown_gaps=(gap,)), True

            sub_sum = self.get_summary(target, 1, frozenset({root_key, tkey}))
            if sub_sum.budget_exhausted:
                any_budget = True
            any_arg_tainted = any(a.is_any_tainted or a.unknown_gaps for a in arg_states)
            if collect_mode:
                for g in sub_sum.gaps:
                    if g.get("kind") != "out_of_model_call" or any_arg_tainted or sub_sum.internal_paths:
                        collected_gaps.append(g)
                _collect_inter_sink_for_call(unit, target, call, arg_states, sub_sum.param_sink_flows, collected_paths)
            _apply_param_mutations(call, env, sub_sum.param_cleared_fields)
            ret_bt = _instantiate_binding_taint(sub_sum.return_taint, arg_states, call, unit.file, target)
            return ret_bt, True

        res = analyze_function_intra(
            unit,
            self.spec,
            max_iterations=self.max_iterations,
            summary_callback=root_cb,
            what_if_callback=self.what_if_callback,
        )
        if res.budget_exhausted:
            any_budget = True
        collected_gaps.extend(res.gaps)
        for path_item in res.paths:
            collected_paths[path_item["id"]] = path_item
        return any_budget


def trace_taint(
    store: GraphStore | None,
    root: Path,
    *,
    sources: list[str] | str,
    sinks: list[str] | str,
    sanitizers: list[str] | str | None = None,
    scope: str = "project",
    files: list[str] | None = None,
    entry: str | None = None,
    max_depth: int = 8,
    max_paths: int = 50,
    max_iterations: int = 64,
    source_policy: SourcePolicy | None = None,
    text_overrides: dict[str, str] | None = None,
    what_if_callback: WhatIfCallback | None = None,
) -> dict[str, Any]:
    """Truy vết dòng dữ liệu `source -> sink` trong hàm và liên hàm (G028 F01)."""
    if scope not in ("project", "file", "function"):
        raise ValueError(f"scope không hợp lệ: {scope!r}")
    spec = _parse_spec(store, sources, sinks, sanitizers, source_policy)
    rel_files, entry_fn = _collect_project_files(
        store,
        root,
        scope=scope,
        files=files,
        entry=entry,
        source_policy=source_policy,
        text_overrides=text_overrides,
    )

    all_units: list[FunctionUnit] = []
    file_texts: dict[str, str] = {}
    parse_gaps: list[dict[str, Any]] = []
    for rel in rel_files:
        try:
            code = load_project_file_text(root, rel, source_policy=source_policy, text_overrides=text_overrides)
        except FileNotFoundError:
            parse_gaps.append({
                "kind": "missing_cfg",
                "file": rel,
                "line": None,
                "symbol": None,
                "detail": f"Không tìm thấy tệp `{rel}` trên đĩa.",
            })
            continue
        file_texts[rel] = code
        units, err = parse_file_functions(rel, code)
        if not units and err:
            parse_gaps.append({
                "kind": "missing_cfg",
                "file": rel,
                "line": None,
                "symbol": None,
                "detail": f"Không dựng được CFG cho `{rel}` ({err}).",
            })
        all_units.extend(units)

    target_units = [u for u in all_units if entry_fn is None or u.name == entry_fn or u.qualified_name == entry_fn]
    if not target_units:
        target_units = all_units

    runner = _InterProceduralRunner(
        all_units,
        file_texts,
        spec,
        max_depth=max_depth,
        max_iterations=max_iterations,
        what_if_callback=what_if_callback,
    )
    collected_paths: dict[str, dict[str, Any]] = {}
    collected_gaps: list[dict[str, Any]] = list(parse_gaps)
    any_budget_exhausted = False
    for u in target_units:
        if runner.run_unit_root(u, collected_paths, collected_gaps):
            any_budget_exhausted = True

    all_paths = sorted(collected_paths.values(), key=lambda p: (p["source_line"], p["sink_line"], p["id"]))
    if len(all_paths) > max_paths:
        all_paths = all_paths[:max_paths]
        any_budget_exhausted = True
        collected_gaps.append({
            "kind": "budget_exhausted",
            "file": None,
            "line": None,
            "symbol": None,
            "detail": f"Số đường truyền vượt trần max_paths ({max_paths}).",
        })

    dedup_gaps = list(_dedup_dicts(collected_gaps))
    reaches = [p for p in all_paths if p["reaches_sink"]]
    verdict = "FOUND" if reaches else ("UNKNOWN" if dedup_gaps else "NO_FLOW")

    return {
        "verdict": verdict,
        "scope": scope,
        "paths": all_paths,
        "gaps": dedup_gaps,
        "budget": {
            "max_depth": max_depth,
            "max_paths": max_paths,
            "exhausted": any_budget_exhausted,
        },
        "simulated": False,
    }
