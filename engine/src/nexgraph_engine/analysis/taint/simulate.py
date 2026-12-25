"""Mô phỏng what-if quy tắc làm sạch tạm thời trên bản sao mô hình (G028 F03).

Kiểm tra chặt chẽ tên hàm, số lượng đối số (arity) và kiểu đối số theo chữ ký trước khi
áp dụng giả định làm sạch trên bản sao tạm; tuyệt đối không ghi `graph.db` hay tệp nguồn.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.taint.cfg import CallExpr, FunctionUnit, normalize_type_name
from nexgraph_engine.analysis.taint.summary import trace_taint
from nexgraph_engine.storage.store.graph_store import GraphStore

_SIG_RE = re.compile(r"^\s*(?:([A-Za-z_.$][\w.$]*)\s*)?\((.*)\)\s*(?:(?::|->|=>)\s*(.+))?\s*$")


@dataclass(frozen=True)
class ParsedSignature:
    """Chữ ký đã chuẩn hoá để kiểm tra arity và kiểu đối số tại điểm gọi."""

    fn_name: str | None
    min_arity: int
    max_arity: int | None
    param_types: tuple[str | None, ...]


def _split_sig_params(raw: str) -> list[str]:
    parts: list[str] = []
    cur: list[str] = []
    depth = 0
    for ch in raw:
        if ch in "(<[{":
            depth += 1
        elif ch in ")>]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            item = "".join(cur).strip()
            if item:
                parts.append(item)
            cur = []
            continue
        cur.append(ch)
    tail = "".join(cur).strip()
    if tail:
        parts.append(tail)
    return parts


def parse_rule_signature(raw_sig: str | None, expected_fn: str) -> tuple[ParsedSignature | None, bool]:
    """Phân tích chuỗi chữ ký; trả `(ParsedSignature, is_valid)`."""
    if raw_sig is None or not raw_sig.strip():
        return None, True
    m = _SIG_RE.match(raw_sig)
    if m is None:
        return None, False

    sig_fn, params_str, _ret = m.groups()
    if sig_fn:
        sig_short = sig_fn.rsplit(".", 1)[-1]
        exp_short = expected_fn.rsplit(".", 1)[-1]
        if sig_fn != expected_fn and sig_short != exp_short:
            return None, False

    raw_params = _split_sig_params(params_str)
    if not raw_params:
        return ParsedSignature(fn_name=sig_fn, min_arity=0, max_arity=0, param_types=()), True

    min_arity = 0
    max_arity: int | None = 0
    param_types: list[str | None] = []
    for p in raw_params:
        if p.startswith("..."):
            max_arity = None
            type_part = p.split(":", 1)[1].strip() if ":" in p else None
            param_types.append(normalize_type_name(type_part))
            continue
        is_opt = "?" in p or "=" in p
        head = p.split("=", 1)[0].strip()
        if ":" in head:
            _, t_raw = head.split(":", 1)
            p_type = normalize_type_name(t_raw)
        else:
            # Dạng rút gọn chỉ ghi kiểu như `(string, number)`
            norm = normalize_type_name(head.rstrip("?"))
            p_type = norm if norm in ("string", "number", "boolean", "object", "array", "any", "unknown") else None
        if not is_opt:
            min_arity += 1
        if max_arity is not None:
            max_arity += 1
        param_types.append(p_type)

    return ParsedSignature(fn_name=sig_fn, min_arity=min_arity, max_arity=max_arity, param_types=tuple(param_types)), True


def _types_compatible(expected: str | None, actual: str | None) -> bool:
    if expected is None or expected in ("any", "unknown"):
        return True
    if actual is None or actual in ("any", "unknown"):
        return True
    return expected == actual


def matches_rule_signature(
    rule: dict[str, Any],
    call: CallExpr,
    arg_types: tuple[str | None, ...],
) -> bool:
    """Kiểm tra tên hàm, số lượng và kiểu đối số có khớp rule what-if hay không."""
    fn = str(rule.get("function_name") or "").strip()
    if not fn:
        return False
    if call.full_name != fn and call.callee_name != fn:
        return False

    parsed, valid = parse_rule_signature(rule.get("signature"), fn)
    if not valid:
        return False
    if parsed is None:
        return True

    argc = len(arg_types)
    if argc < parsed.min_arity:
        return False
    if parsed.max_arity is not None and argc > parsed.max_arity:
        return False

    for idx, actual_type in enumerate(arg_types):
        exp_type = parsed.param_types[idx] if idx < len(parsed.param_types) else (
            parsed.param_types[-1] if parsed.max_arity is None and parsed.param_types else None
        )
        if not _types_compatible(exp_type, actual_type):
            return False
    return True


def _normalize_what_if_rules(rules: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for idx, raw in enumerate(rules or [], start=1):
        if not isinstance(raw, dict):
            raise ValueError(f"Rule mô phỏng #{idx} không hợp lệ")
        fn = str(raw.get("function_name") or "").strip()
        if not fn:
            raise ValueError(f"Rule mô phỏng #{idx} thiếu `function_name`")
        rid = str(raw.get("id") or f"whatif:{idx}").strip()
        clears = raw.get("clears_property_paths")
        norm_clears = [str(p).strip() for p in clears if str(p).strip()] if isinstance(clears, list) else None
        out.append({
            "id": rid,
            "function_name": fn,
            "signature": raw.get("signature"),
            "clears_property_paths": norm_clears,
            "enabled": bool(raw.get("enabled", True)),
        })
    return out


def simulate_taint(
    store: GraphStore | None,
    root: Path,
    *,
    sources: list[str] | str,
    sinks: list[str] | str,
    rules: list[dict[str, Any]] | None = None,
    sanitizers: list[str] | str | None = None,
    scope: str = "project",
    files: list[str] | None = None,
    entry: str | None = None,
    max_depth: int = 8,
    max_paths: int = 50,
    max_iterations: int = 64,
    source_policy: SourcePolicy | None = None,
    text_overrides: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Chạy mô phỏng what-if trên bản sao mô hình tạm; tắt mô phỏng giữ nguyên ID gốc (G028 F03)."""
    norm_rules = _normalize_what_if_rules(rules)
    baseline = trace_taint(
        store,
        root,
        sources=sources,
        sinks=sinks,
        sanitizers=sanitizers,
        scope=scope,
        files=files,
        entry=entry,
        max_depth=max_depth,
        max_paths=max_paths,
        max_iterations=max_iterations,
        source_policy=source_policy,
        text_overrides=text_overrides,
        what_if_callback=None,
    )

    baseline_paths = [p for p in baseline["paths"] if p["reaches_sink"]]
    baseline_ids = [p["id"] for p in baseline_paths]
    enabled_rules = [r for r in norm_rules if r["enabled"]]

    if not enabled_rules:
        return {
            "simulated": True,
            "baseline_verdict": baseline["verdict"],
            "simulated_verdict": baseline["verdict"],
            "applied_rules": [],
            "baseline_path_ids": baseline_ids,
            "remaining_paths": baseline_paths,
            "eliminated_path_ids": [],
            "gaps": baseline["gaps"],
            "disclaimer": (
                "Không có rule what-if nào đang bật; giữ nguyên kết quả và ID đường truyền gốc. "
                "Không sửa graph.db hoặc tệp nguồn."
            ),
        }

    applied_rule_ids: set[str] = set()

    def what_if_cb(call: CallExpr, arg_types: tuple[str | None, ...], unit: FunctionUnit) -> dict[str, Any] | None:
        for r in enabled_rules:
            if matches_rule_signature(r, call, arg_types):
                applied_rule_ids.add(r["id"])
                return r
        return None

    sim = trace_taint(
        store,
        root,
        sources=sources,
        sinks=sinks,
        sanitizers=sanitizers,
        scope=scope,
        files=files,
        entry=entry,
        max_depth=max_depth,
        max_paths=max_paths,
        max_iterations=max_iterations,
        source_policy=source_policy,
        text_overrides=text_overrides,
        what_if_callback=what_if_cb,
    )

    remaining_paths = [p for p in sim["paths"] if p["reaches_sink"]]
    remaining_ids = {p["id"] for p in remaining_paths}
    eliminated_ids = [pid for pid in baseline_ids if pid not in remaining_ids]
    applied_rules = [r for r in enabled_rules if r["id"] in applied_rule_ids]

    return {
        "simulated": True,
        "baseline_verdict": baseline["verdict"],
        "simulated_verdict": sim["verdict"],
        "applied_rules": applied_rules,
        "baseline_path_ids": baseline_ids,
        "remaining_paths": remaining_paths,
        "eliminated_path_ids": eliminated_ids,
        "gaps": sim["gaps"],
        "disclaimer": (
            "Kết quả mô phỏng what-if trên bản sao mô hình tạm thời; "
            "không sửa graph.db hay tệp nguồn và không phải xác nhận runtime."
        ),
    }
