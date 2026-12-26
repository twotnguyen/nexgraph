"""Phân tích dòng dữ liệu taint nội hàm (G028 F01): phân biệt trường, gán hằng, rẽ nhánh và vòng lặp."""
from __future__ import annotations

import hashlib
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any

from nexgraph_engine.analysis.taint.cfg import (
    CallExpr,
    ExprNode,
    FunctionUnit,
    is_builtin_safe_callee,
    normalize_type_name,
)


@dataclass(frozen=True)
class TaintSpec:
    """Đặc tả tường minh nguồn, đích và bộ làm sạch (không tự đặt tên giả mặc định)."""

    sources: frozenset[str]
    sinks: frozenset[str]
    sanitizers: frozenset[str] = frozenset()
    source_locations: frozenset[tuple[str, int]] = frozenset()
    sink_locations: frozenset[tuple[str, int]] = frozenset()
    sanitizer_locations: frozenset[tuple[str, int]] = frozenset()


@dataclass(frozen=True)
class TaintOrigin:
    """Một đường truyền taint từ nguồn (hoặc tham số hình thức) tới trạng thái hiện tại."""

    source_file: str
    source_line: int
    symbol: str
    steps: tuple[dict[str, Any], ...]
    param_index: int | None = None
    param_prop: tuple[str, ...] = ()
    branch_reason: str | None = None
    sanitizers_hit: tuple[str, ...] = ()


@dataclass(frozen=True)
class BindingTaint:
    """Trạng thái taint của một binding có bảo toàn `exclusions` theo từng thuộc tính."""

    whole_origins: tuple[TaintOrigin, ...] = ()
    tainted_fields: dict[tuple[str, ...], tuple[TaintOrigin, ...]] = field(default_factory=dict)
    exclusions: frozenset[tuple[str, ...]] = frozenset()
    clean_steps: dict[tuple[str, ...], tuple[dict[str, Any], ...]] = field(default_factory=dict)
    unknown_gaps: tuple[dict[str, Any], ...] = ()
    sanitizer_marker: tuple[str, dict[str, Any]] | None = None
    clears_paths_marker: tuple[tuple[str, ...], ...] = ()

    @property
    def is_any_tainted(self) -> bool:
        return bool(self.whole_origins or self.tainted_fields)

    def is_path_excluded(self, prop_path: tuple[str, ...]) -> bool:
        if not prop_path:
            return False
        for k in range(1, len(prop_path) + 1):
            if prop_path[:k] in self.exclusions:
                return True
        return False

    def is_path_clean(self, prop_path: tuple[str, ...]) -> bool:
        if self.is_path_excluded(prop_path):
            return prop_path not in self.tainted_fields
        if prop_path in self.tainted_fields:
            return False
        for k in range(1, len(prop_path)):
            if prop_path[:k] in self.tainted_fields:
                return False
        return not self.whole_origins

    def read_path(self, prop_path: tuple[str, ...], base_name: str = "") -> tuple[BindingTaint, list[str]]:
        """Đọc giá trị của `base` hoặc `base.prop_path`, giữ nguyên `exclusions` sạch."""
        preserved = [_fmt_exclusion(base_name, p) for p in sorted(self.exclusions)]
        if not prop_path:
            return self, preserved

        if self.is_path_excluded(prop_path) and prop_path not in self.tainted_fields:
            # Trường đã được làm sạch riêng lẻ -> không làm bẩn lại từ base `whole_origins`.
            clean_trace = self.clean_steps.get(prop_path, ())
            marker = (("", clean_trace[-1]) if clean_trace else None)
            return BindingTaint(exclusions=frozenset({()}), clean_steps={(): clean_trace} if clean_trace else {}, sanitizer_marker=marker), preserved

        matched_origins: list[TaintOrigin] = []
        if prop_path in self.tainted_fields:
            matched_origins.extend(self.tainted_fields[prop_path])
        else:
            for k in range(1, len(prop_path)):
                pref = prop_path[:k]
                if pref in self.tainted_fields:
                    matched_origins.extend(self.tainted_fields[pref])
            if not matched_origins and self.whole_origins:
                matched_origins.extend(self.whole_origins)

        # Kiểm tra các trường con nếu prop_path là một nhánh trung gian
        sub_fields: dict[tuple[str, ...], tuple[TaintOrigin, ...]] = {}
        sub_excl: set[tuple[str, ...]] = set()
        plen = len(prop_path)
        for fp, forigs in self.tainted_fields.items():
            if len(fp) > plen and fp[:plen] == prop_path:
                sub_fields[fp[plen:]] = forigs
        for ep in self.exclusions:
            if len(ep) > plen and ep[:plen] == prop_path:
                sub_excl.add(ep[plen:])

        return (
            BindingTaint(
                whole_origins=_dedup_origins(matched_origins),
                tainted_fields=sub_fields,
                exclusions=frozenset(sub_excl),
                unknown_gaps=self.unknown_gaps,
            ),
            preserved,
        )

    def assign_field(self, prop_path: tuple[str, ...], rhs: BindingTaint, base_name: str = "") -> BindingTaint:
        """Gán `obj.a = rhs` không làm bẩn `obj.b` và giữ nguyên `exclusions` của các trường sạch khác."""
        if not prop_path:
            return rhs

        new_fields = {k: v for k, v in self.tainted_fields.items() if k[:len(prop_path)] != prop_path}
        new_excl = {e for e in self.exclusions if e[:len(prop_path)] != prop_path}
        new_clean_steps = dict(self.clean_steps)

        if rhs.is_any_tainted:
            if rhs.whole_origins:
                new_fields[prop_path] = rhs.whole_origins
            for fp, forigs in rhs.tainted_fields.items():
                new_fields[prop_path + fp] = forigs
            for ep in rhs.exclusions:
                if ep:
                    new_excl.add(prop_path + ep)
        else:
            # Gán hằng hoặc kết quả sanitizer vào `prop_path` -> thêm `prop_path` vào exclusions!
            new_excl.add(prop_path)
            if rhs.sanitizer_marker is not None:
                _, s_step = rhs.sanitizer_marker
                new_clean_steps[prop_path] = (s_step,)

        return BindingTaint(
            whole_origins=self.whole_origins,
            tainted_fields=new_fields,
            exclusions=frozenset(new_excl),
            clean_steps=new_clean_steps,
            unknown_gaps=tuple(dict.fromkeys(self.unknown_gaps)) if not rhs.unknown_gaps else _dedup_dicts((*self.unknown_gaps, *rhs.unknown_gaps)),
        )


def _fmt_exclusion(base_name: str, prop: tuple[str, ...]) -> str:
    joined = ".".join(prop)
    if not joined:
        return base_name or "<value>"
    return f"{base_name}.{joined}" if base_name else joined


def _step_sig(step: dict[str, Any]) -> tuple[Any, ...]:
    return (
        step.get("kind"),
        step.get("file"),
        step.get("line"),
        step.get("binding_name"),
        tuple(step.get("property_path") or ()),
        step.get("reason"),
    )


def _origin_sig(o: TaintOrigin) -> tuple[Any, ...]:
    return (
        o.source_file,
        o.source_line,
        o.symbol,
        o.param_index,
        o.param_prop,
        o.branch_reason,
        tuple(_step_sig(s) for s in o.steps),
    )


def _dedup_origins(origins: list[TaintOrigin] | tuple[TaintOrigin, ...]) -> tuple[TaintOrigin, ...]:
    seen: set[tuple[Any, ...]] = set()
    out: list[TaintOrigin] = []
    for o in origins:
        sig = _origin_sig(o)
        if sig not in seen:
            seen.add(sig)
            out.append(o)
    return tuple(out)


def _dedup_dicts(items: tuple[dict[str, Any], ...] | list[dict[str, Any]]) -> tuple[dict[str, Any], ...]:
    seen: set[tuple[Any, ...]] = set()
    out: list[dict[str, Any]] = []
    for d in items:
        key = (d.get("kind"), d.get("file"), d.get("line"), d.get("symbol"))
        if key not in seen:
            seen.add(key)
            out.append(d)
    return tuple(out)


def _append_step_to_taint(taint: BindingTaint, step: dict[str, Any]) -> BindingTaint:
    if not taint.is_any_tainted:
        return taint
    new_whole = tuple(
        replace(o, steps=(*o.steps, step))
        if not o.steps or _step_sig(o.steps[-1]) != _step_sig(step)
        else o
        for o in taint.whole_origins
    )
    new_fields = {
        fp: tuple(
            replace(o, steps=(*o.steps, step))
            if not o.steps or _step_sig(o.steps[-1]) != _step_sig(step)
            else o
            for o in origs
        )
        for fp, origs in taint.tainted_fields.items()
    }
    return replace(taint, whole_origins=new_whole, tainted_fields=new_fields)


def _add_branch_reason(taint: BindingTaint, branch_reason: str | None) -> BindingTaint:
    if not branch_reason or not taint.is_any_tainted:
        return taint
    new_whole = tuple(
        replace(o, branch_reason=f"{o.branch_reason} && {branch_reason}" if o.branch_reason else branch_reason)
        for o in taint.whole_origins
    )
    new_fields = {
        fp: tuple(
            replace(o, branch_reason=f"{o.branch_reason} && {branch_reason}" if o.branch_reason else branch_reason)
            for o in origs
        )
        for fp, origs in taint.tainted_fields.items()
    }
    return replace(taint, whole_origins=new_whole, tainted_fields=new_fields)


def join_binding_taint(a: BindingTaint | None, b: BindingTaint | None) -> BindingTaint:
    """Hợp trạng thái taint tại điểm nhập nhánh: giữ cả hai khả năng, chỉ giữ exclusion nếu sạch ở mọi nhánh bẩn."""
    if a is None:
        return b or BindingTaint()
    if b is None:
        return a

    merged_whole = _dedup_origins((*a.whole_origins, *b.whole_origins))
    all_fields = set(a.tainted_fields) | set(b.tainted_fields)
    merged_fields: dict[tuple[str, ...], tuple[TaintOrigin, ...]] = {}
    for fp in sorted(all_fields):
        origs: list[TaintOrigin] = []
        if fp in a.tainted_fields:
            origs.extend(a.tainted_fields[fp])
        elif a.whole_origins and not a.is_path_excluded(fp):
            origs.extend(a.whole_origins)
        if fp in b.tainted_fields:
            origs.extend(b.tainted_fields[fp])
        elif b.whole_origins and not b.is_path_excluded(fp):
            origs.extend(b.whole_origins)
        if origs:
            merged_fields[fp] = _dedup_origins(origs)

    # Một exclusion `ep` được giữ sau hợp nhánh chỉ khi nó không bị bẩn ở cả `a` lẫn `b`.
    candidate_excl = a.exclusions | b.exclusions
    kept_excl = frozenset(
        ep for ep in candidate_excl
        if ep not in merged_fields and a.is_path_clean(ep) and b.is_path_clean(ep)
    )
    merged_clean: dict[tuple[str, ...], tuple[dict[str, Any], ...]] = {}
    for ep in kept_excl:
        steps = (*a.clean_steps.get(ep, ()), *b.clean_steps.get(ep, ()))
        if steps:
            merged_clean[ep] = steps

    return BindingTaint(
        whole_origins=merged_whole,
        tainted_fields=merged_fields,
        exclusions=kept_excl,
        clean_steps=merged_clean,
        unknown_gaps=_dedup_dicts((*a.unknown_gaps, *b.unknown_gaps)),
    )


def join_envs(envs: list[dict[str, BindingTaint]]) -> dict[str, BindingTaint]:
    if not envs:
        return {}
    if len(envs) == 1:
        return dict(envs[0])
    all_keys: set[str] = set()
    for e in envs:
        all_keys.update(e.keys())
    out: dict[str, BindingTaint] = {}
    for k in sorted(all_keys):
        cur: BindingTaint | None = None
        for env in envs:
            if k in env:
                cur = env[k] if cur is None else join_binding_taint(cur, env[k])
        if cur is not None:
            out[k] = cur
    return out


def _env_sig(env: dict[str, BindingTaint]) -> tuple[Any, ...]:
    items = []
    for k in sorted(env):
        bt = env[k]
        items.append((
            k,
            tuple(_origin_sig(o) for o in bt.whole_origins),
            tuple((fp, tuple(_origin_sig(o) for o in origs)) for fp, origs in sorted(bt.tainted_fields.items())),
            tuple(sorted(bt.exclusions)),
            tuple((g.get("kind"), g.get("line"), g.get("symbol")) for g in bt.unknown_gaps),
        ))
    return tuple(items)


def _matches_target(name: str, full_name: str, file: str, line: int, names: frozenset[str], locs: frozenset[tuple[str, int]]) -> bool:
    if (file, line) in locs or (full_name and full_name in names):
        return True
    return bool(name and name in names)


def _make_step(
    *,
    kind: str,
    file: str,
    line: int,
    col: int | None = None,
    binding_name: str | None = None,
    property_path: tuple[str, ...] | None = None,
    exclusions: list[str] | None = None,
    reason: str | None = None,
    branch_condition: str | None = None,
    in_model: bool = True,
) -> dict[str, Any]:
    return {
        "order": 0,
        "kind": kind,
        "file": file,
        "line": line,
        "col": col,
        "node_id": None,
        "binding_name": binding_name,
        "property_path": list(property_path) if property_path else None,
        "exclusions": exclusions or [],
        "reason": reason,
        "branch_condition": branch_condition,
        "in_model": in_model,
    }


def make_path_id(file: str, source_line: int, sink_line: int, steps: list[dict[str, Any]], branch_reason: str | None) -> str:
    raw = "|".join([
        file,
        str(source_line),
        str(sink_line),
        branch_reason or "",
        ",".join(f"{s.get('file')}:{s.get('line')}:{s.get('kind')}:{s.get('binding_name')}" for s in steps),
    ])
    return f"tp_{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]}"


@dataclass
class IntraAnalysisResult:
    """Kết quả phân tích taint nội hàm (và phần giao diện cho tóm tắt liên hàm)."""

    unit: FunctionUnit
    paths: list[dict[str, Any]]
    gaps: list[dict[str, Any]]
    return_taint: BindingTaint
    exit_param_taints: dict[int, BindingTaint]
    budget_exhausted: bool = False


SummaryCallback = Callable[[CallExpr, list[BindingTaint], dict[str, BindingTaint], bool], tuple[BindingTaint, bool] | None]
WhatIfCallback = Callable[[CallExpr, tuple[str | None, ...], FunctionUnit], dict[str, Any] | None]


def _infer_expr_type(expr: ExprNode, unit: FunctionUnit) -> str | None:
    if expr.type_hint:
        return normalize_type_name(expr.type_hint)
    if expr.var is not None:
        if expr.var.type_hint:
            return normalize_type_name(expr.var.type_hint)
        return unit.var_types.get(expr.var.binding_id)
    return None


class _IntraAnalyzer:
    """Bộ phân tích nội hàm theo CFG 2 pha: hội tụ trạng thái → thu thập đường & return."""

    def __init__(
        self,
        unit: FunctionUnit,
        spec: TaintSpec,
        *,
        summary_callback: SummaryCallback | None,
        what_if_callback: WhatIfCallback | None,
    ) -> None:
        self.unit = unit
        self.spec = spec
        self.summary_callback = summary_callback
        self.what_if_callback = what_if_callback
        self.collected_paths: dict[str, dict[str, Any]] = {}
        self.collected_gaps: list[dict[str, Any]] = []
        self.return_taints: list[BindingTaint] = []
        self.collect_mode = False
        if unit.has_parse_error:
            self.collected_gaps.append({
                "kind": "missing_cfg",
                "file": unit.file,
                "line": unit.line_start,
                "symbol": unit.qualified_name,
                "detail": f"Tệp {unit.file} có lỗi cú pháp AST; CFG chỉ phân tích được một phần.",
            })

    def eval_expr(self, expr: ExprNode | None, env: dict[str, BindingTaint], branch_ctx: str | None) -> BindingTaint:
        if expr is None or expr.is_constant:
            return BindingTaint()
        if expr.kind == "var" and expr.var is not None:
            return self._eval_var(expr, env, branch_ctx)
        if expr.kind == "object":
            return self._eval_object(expr, env, branch_ctx)
        if expr.kind == "call" and expr.call is not None:
            return self.eval_call(expr.call, env, branch_ctx)
        merged = BindingTaint()
        for ch in expr.children:
            ct = self.eval_expr(ch, env, branch_ctx)
            if ct.is_any_tainted or ct.unknown_gaps:
                merged = join_binding_taint(merged, ct)
        return merged

    def _eval_var(self, expr: ExprNode, env: dict[str, BindingTaint], branch_ctx: str | None) -> BindingTaint:
        v = expr.var
        assert v is not None
        if _matches_target(v.name, v.full_path, self.unit.file, v.line, self.spec.sources, self.spec.source_locations):
            step = _make_step(
                kind="source",
                file=self.unit.file,
                line=v.line,
                col=v.col,
                binding_name=v.full_path,
                reason=f"Nguồn `{v.full_path}`",
                branch_condition=branch_ctx,
            )
            return BindingTaint(
                whole_origins=(TaintOrigin(self.unit.file, v.line, v.full_path, (step,), branch_reason=branch_ctx),)
            )
        state = env.get(v.binding_id, BindingTaint())
        val, _ = state.read_path(v.property_path, v.name)
        if v.property_path and val.is_any_tainted:
            step = _make_step(
                kind="property_access",
                file=self.unit.file,
                line=v.line,
                col=v.col,
                binding_name=v.name,
                property_path=v.property_path,
                exclusions=[_fmt_exclusion(v.name, p) for p in sorted(state.exclusions)],
                reason=f"Đọc thuộc tính `{v.full_path}`",
                branch_condition=branch_ctx,
            )
            return _append_step_to_taint(val, step)
        return val

    def _eval_object(self, expr: ExprNode, env: dict[str, BindingTaint], branch_ctx: str | None) -> BindingTaint:
        tainted_fields: dict[tuple[str, ...], tuple[TaintOrigin, ...]] = {}
        excl: set[tuple[str, ...]] = set()
        clean_steps: dict[tuple[str, ...], tuple[dict[str, Any], ...]] = {}
        gaps: list[dict[str, Any]] = []
        for fname, fval in expr.object_fields:
            ft = self.eval_expr(fval, env, branch_ctx)
            gaps.extend(ft.unknown_gaps)
            if ft.whole_origins:
                tainted_fields[(fname,)] = ft.whole_origins
            for sub_p, sub_o in ft.tainted_fields.items():
                tainted_fields[(fname, *sub_p)] = sub_o
            if not ft.is_any_tainted:
                excl.add((fname,))
                if ft.sanitizer_marker is not None:
                    clean_steps[(fname,)] = (ft.sanitizer_marker[1],)
        return BindingTaint(
            tainted_fields=tainted_fields,
            exclusions=frozenset(excl),
            clean_steps=clean_steps,
            unknown_gaps=_dedup_dicts(gaps),
        )

    def _record_sink_flow(
        self,
        call: CallExpr,
        arg_expr: ExprNode,
        arg_taint: BindingTaint,
        env: dict[str, BindingTaint],
        branch_ctx: str | None,
    ) -> None:
        if not self.collect_mode:
            return
        if not arg_taint.is_any_tainted:
            self.collected_gaps.extend(arg_taint.unknown_gaps)
            return

        base_name = arg_expr.var.name if arg_expr.var is not None else ""
        base_excl = env.get(arg_expr.var.binding_id, BindingTaint()).exclusions if arg_expr.var else frozenset()
        preserved_excl = sorted({_fmt_exclusion(base_name, p) for p in (arg_taint.exclusions | base_excl)})

        all_origins = list(arg_taint.whole_origins)
        for forigs in arg_taint.tainted_fields.values():
            all_origins.extend(forigs)

        for orig in _dedup_origins(all_origins):
            sink_step = _make_step(
                kind="sink",
                file=self.unit.file,
                line=call.line,
                col=call.col,
                binding_name=arg_expr.var.full_path if arg_expr.var is not None else call.full_name,
                property_path=arg_expr.var.property_path if arg_expr.var is not None and arg_expr.var.property_path else None,
                exclusions=preserved_excl,
                reason=f"Tới đích `{call.full_name}`",
                branch_condition=orig.branch_reason or branch_ctx,
            )
            full_steps = [dict(s) for s in orig.steps]
            if not full_steps or _step_sig(full_steps[-1]) != _step_sig(sink_step):
                full_steps.append(sink_step)
            for idx, st in enumerate(full_steps, start=1):
                st["order"] = idx
            pid = make_path_id(self.unit.file, orig.source_line, call.line, full_steps, orig.branch_reason or branch_ctx)
            self.collected_paths[pid] = {
                "id": pid,
                "source_line": orig.source_line,
                "sink_line": call.line,
                "steps": full_steps,
                "sanitizers_hit": list(orig.sanitizers_hit),
                "exclusions_preserved": preserved_excl,
                "reaches_sink": True,
                "branch_reason": orig.branch_reason or branch_ctx,
            }

    def _apply_sanitizer(
        self,
        call: CallExpr,
        arg_states: list[BindingTaint],
        matched_what_if: dict[str, Any] | None,
        branch_ctx: str | None,
    ) -> BindingTaint:
        clears_paths: tuple[tuple[str, ...], ...] = ()
        if matched_what_if is not None:
            raw_clears = matched_what_if.get("clears_property_paths") or []
            clears_paths = tuple(tuple(str(p).split(".")) for p in raw_clears if str(p).strip())
        san_step = _make_step(
            kind="sanitizer",
            file=self.unit.file,
            line=call.line,
            col=call.col,
            binding_name=call.full_name,
            reason=f"Làm sạch bởi `{call.full_name}`" + (" (what-if)" if matched_what_if else ""),
            branch_condition=branch_ctx,
        )
        if not (clears_paths and arg_states):
            return BindingTaint(sanitizer_marker=(call.full_name, san_step))

        base_st = arg_states[0]
        new_fields = {
            k: v for k, v in base_st.tainted_fields.items()
            if not any(k[:len(cp)] == cp or (len(cp) > 1 and k[:len(cp) - 1] == cp[1:]) for cp in clears_paths)
        }
        new_excl = set(base_st.exclusions)
        for cp in clears_paths:
            norm_cp = cp[1:] if len(cp) > 1 and call.args and call.args[0].var and cp[0] == call.args[0].var.name else cp
            new_excl.add(norm_cp)
        return BindingTaint(
            whole_origins=base_st.whole_origins,
            tainted_fields=new_fields,
            exclusions=frozenset(new_excl),
            clean_steps={**base_st.clean_steps, **{p: (san_step,) for p in new_excl}},
            sanitizer_marker=(call.full_name, san_step),
        )

    _TAINT_PRESERVING_METHODS = frozenset({
        "trim", "trimStart", "trimEnd", "trimLeft", "trimRight",
        "strip", "lstrip", "rstrip",
        "lower", "upper", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase",
        "title", "capitalize", "casefold", "swapcase",
        "replace", "replaceAll", "slice", "substring", "substr",
        "split", "rsplit", "splitlines", "partition", "rpartition",
        "join", "concat", "append", "extend",
        "padStart", "padEnd", "ljust", "rjust", "center", "zfill",
        "format", "format_map", "encode", "decode",
        "removeprefix", "removesuffix",
        "normalize", "repeat", "charAt", "at",
        "toString", "valueOf",
    })

    def eval_call(self, call: CallExpr, env: dict[str, BindingTaint], branch_ctx: str | None) -> BindingTaint:
        arg_states = [self.eval_expr(a, env, branch_ctx) for a in call.args]
        arg_types = tuple(_infer_expr_type(a, self.unit) for a in call.args)

        if _matches_target(call.callee_name, call.full_name, self.unit.file, call.line, self.spec.sources, self.spec.source_locations):
            step = _make_step(
                kind="source",
                file=self.unit.file,
                line=call.line,
                col=call.col,
                binding_name=call.full_name,
                reason=f"Nguồn `{call.full_name}()`",
                branch_condition=branch_ctx,
            )
            return BindingTaint(
                whole_origins=(TaintOrigin(self.unit.file, call.line, call.full_name, (step,), branch_reason=branch_ctx),)
            )

        recv_taint = BindingTaint()
        recv_expr: ExprNode | None = None
        if call.receiver is not None:
            recv_expr = ExprNode(
                kind="var",
                line=call.receiver.line,
                col=call.receiver.col,
                end_col=call.receiver.end_col,
                var=call.receiver,
            )
            recv_taint = self.eval_expr(recv_expr, env, branch_ctx)
        elif call.receiver_expr is not None:
            recv_expr = call.receiver_expr
            recv_taint = self.eval_expr(call.receiver_expr, env, branch_ctx)

        if _matches_target(call.callee_name, call.full_name, self.unit.file, call.line, self.spec.sinks, self.spec.sink_locations):
            for arg_expr, arg_taint in zip(call.args, arg_states, strict=True):
                self._record_sink_flow(call, arg_expr, arg_taint, env, branch_ctx)
            if recv_taint.is_any_tainted and recv_expr is not None:
                self._record_sink_flow(call, recv_expr, recv_taint, env, branch_ctx)
            return BindingTaint()

        matched_what_if = self.what_if_callback(call, arg_types, self.unit) if self.what_if_callback is not None else None
        is_explicit_san = _matches_target(
            call.callee_name, call.full_name, self.unit.file, call.line, self.spec.sanitizers, self.spec.sanitizer_locations,
        )
        if is_explicit_san or matched_what_if is not None:
            return self._apply_sanitizer(call, arg_states, matched_what_if, branch_ctx)

        if self.summary_callback is not None:
            resolved = self.summary_callback(call, arg_states, env, self.collect_mode)
            if resolved is not None and resolved[1]:
                return resolved[0]

        if (
            call.callee_name in self._TAINT_PRESERVING_METHODS
            or is_builtin_safe_callee(call.callee_name)
            or is_builtin_safe_callee(call.full_name)
        ):
            merged = recv_taint
            for a_st in arg_states:
                merged = join_binding_taint(merged, a_st)
            return merged

        if (
            recv_taint.is_any_tainted
            or recv_taint.unknown_gaps
            or any(a.is_any_tainted or a.unknown_gaps for a in arg_states)
        ):
            gap = {
                "kind": "out_of_model_call",
                "file": self.unit.file,
                "line": call.line,
                "symbol": call.full_name or call.callee_name,
                "detail": f"Lời gọi `{call.full_name or call.callee_name}` nằm ngoài mô hình nên không khẳng định an toàn.",
            }
            if self.collect_mode:
                self.collected_gaps.append(gap)
            return BindingTaint(unknown_gaps=(gap,))
        return BindingTaint()

    def process_block(self, bid: str, in_env: dict[str, BindingTaint]) -> dict[str, BindingTaint]:
        env = dict(in_env)
        blk = self.unit.blocks[bid]
        branch_ctx: str | None = None
        for _, b_kind, _, b_cond in self.unit.control_deps.get(bid, []):
            if b_cond:
                lbl = b_cond if b_kind == "true" else f"!({b_cond})"
                branch_ctx = f"{branch_ctx} && {lbl}" if branch_ctx else lbl

        for st in blk.stmts:
            if st.kind == "assign" and st.target is not None:
                rhs_taint = self.eval_expr(st.rhs, env, branch_ctx)
                tgt = st.target
                if not tgt.property_path:
                    if rhs_taint.is_any_tainted:
                        step = _make_step(
                            kind="definition" if st.is_declaration else "assign",
                            file=self.unit.file,
                            line=st.line,
                            col=st.col,
                            binding_name=tgt.name,
                            exclusions=[_fmt_exclusion(tgt.name, p) for p in sorted(rhs_taint.exclusions)],
                            reason=st.text[:160],
                            branch_condition=branch_ctx,
                        )
                        env[tgt.binding_id] = _append_step_to_taint(rhs_taint, step)
                    else:
                        env[tgt.binding_id] = rhs_taint
                else:
                    cur_obj = env.get(tgt.binding_id, BindingTaint())
                    updated = cur_obj.assign_field(tgt.property_path, rhs_taint, tgt.name)
                    if rhs_taint.is_any_tainted:
                        step = _make_step(
                            kind="assign",
                            file=self.unit.file,
                            line=st.line,
                            col=st.col,
                            binding_name=tgt.name,
                            property_path=tgt.property_path,
                            exclusions=[_fmt_exclusion(tgt.name, p) for p in sorted(updated.exclusions)],
                            reason=st.text[:160],
                            branch_condition=branch_ctx,
                        )
                        updated = _append_step_to_taint(updated, step)
                    env[tgt.binding_id] = updated
            elif st.kind == "return" and st.rhs is not None:
                rt = self.eval_expr(st.rhs, env, branch_ctx)
                if self.collect_mode and (rt.is_any_tainted or rt.exclusions or rt.unknown_gaps):
                    ret_step = _make_step(
                        kind="return",
                        file=self.unit.file,
                        line=st.line,
                        col=st.col,
                        reason=st.text[:160],
                        branch_condition=branch_ctx,
                    )
                    self.return_taints.append(_append_step_to_taint(rt, ret_step))
            elif st.rhs is not None:
                self.eval_expr(st.rhs, env, branch_ctx)
            else:
                for c in st.calls:
                    self.eval_call(c, env, branch_ctx)
        return env


def analyze_function_intra(
    unit: FunctionUnit,
    spec: TaintSpec,
    *,
    initial_param_taints: dict[int, BindingTaint] | None = None,
    max_iterations: int = 64,
    summary_callback: SummaryCallback | None = None,
    what_if_callback: WhatIfCallback | None = None,
) -> IntraAnalysisResult:
    """Chạy phân tích lan truyền taint tiến trên CFG của một hàm đến điểm hội tụ."""
    preds: dict[str, list[tuple[str, str, str | None]]] = {bid: [] for bid in unit.blocks}
    for e in unit.edges:
        preds.setdefault(e.dst, []).append((e.src, e.kind, e.condition))

    init_env: dict[str, BindingTaint] = {}
    if initial_param_taints:
        for idx, p in enumerate(unit.params):
            if idx in initial_param_taints:
                init_env[p.binding_id] = initial_param_taints[idx]

    in_envs: dict[str, dict[str, BindingTaint]] = {unit.entry_id: init_env}
    out_envs: dict[str, dict[str, BindingTaint]] = {unit.entry_id: dict(init_env)}
    analyzer = _IntraAnalyzer(unit, spec, summary_callback=summary_callback, what_if_callback=what_if_callback)

    worklist: list[str] = [bid for bid in unit.blocks if bid != unit.entry_id]
    iters = 0
    limit = max(16, max_iterations)
    while worklist and iters < limit:
        iters += 1
        next_round: list[str] = []
        for bid in worklist:
            incoming_envs: list[dict[str, BindingTaint]] = []
            for p_bid, e_kind, e_cond in preds.get(bid, []):
                if p_bid not in out_envs:
                    continue
                p_env = out_envs[p_bid]
                if e_kind in ("true", "false") and e_cond:
                    p_env = {k: _add_branch_reason(v, e_cond) for k, v in p_env.items()}
                incoming_envs.append(p_env)
            if not incoming_envs:
                continue
            merged_in = join_envs(incoming_envs)
            new_out = analyzer.process_block(bid, merged_in)
            if bid not in out_envs or _env_sig(new_out) != _env_sig(out_envs[bid]):
                in_envs[bid] = merged_in
                out_envs[bid] = new_out
                for e in unit.edges:
                    if e.src == bid and e.dst not in next_round:
                        next_round.append(e.dst)
        worklist = next_round

    budget_exhausted = bool(worklist and iters >= limit)
    if budget_exhausted:
        analyzer.collected_gaps.append({
            "kind": "budget_exhausted",
            "file": unit.file,
            "line": unit.line_start,
            "symbol": unit.qualified_name,
            "detail": f"Vòng lặp trong `{unit.qualified_name}` chạm giới hạn hội tụ ({limit} lượt).",
        })

    analyzer.collect_mode = True
    for bid in unit.blocks:
        if bid != unit.entry_id and bid in in_envs:
            analyzer.process_block(bid, in_envs[bid])

    exit_env = out_envs.get(unit.exit_id, {})
    exit_param_taints = {idx: exit_env.get(p.binding_id, BindingTaint()) for idx, p in enumerate(unit.params)}
    agg_return = BindingTaint()
    for rt in analyzer.return_taints:
        agg_return = join_binding_taint(agg_return, rt)

    return IntraAnalysisResult(
        unit=unit,
        paths=sorted(analyzer.collected_paths.values(), key=lambda p: (p["source_line"], p["sink_line"], p["id"])),
        gaps=list(_dedup_dicts(analyzer.collected_gaps)),
        return_taint=agg_return,
        exit_param_taints=exit_param_taints,
        budget_exhausted=budget_exhausted,
    )
