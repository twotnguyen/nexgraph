"""Tổng hợp báo cáo đánh giá truy hồi offline (G040 / D08) — thuần tầng `analysis.query`.

Module này TUYỆT ĐỐI không import `tools/eval/*` và không thực thi bất kỳ script nào từ kho người dùng;
chỉ cung cấp hàm toán học thuần cho đánh giá ghép cặp, kiểm tra tách nguồn `dev`/`holdout`,
cổng duyệt tuning trên `holdout` (`Hoãn có điều kiện` khi chưa thắng thống kê hoặc tụt MRR/Recall@k),
và đọc/lọc báo cáo JSON có phiên bản theo `SourcePolicy`.
"""
from __future__ import annotations

import json
import math
import random
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from nexgraph_engine.analysis.query.source_policy import SourcePolicy

if TYPE_CHECKING:
    from nexgraph_engine.storage.store.graph_store import GraphStore

EVAL_SUMMARY_VERSION = "m5.v1"
SUPPORTED_REPORT_VERSIONS = frozenset({"1.0", "m5.v1"})
DEFAULT_BOOTSTRAP_SEED = 42
DEFAULT_BOOTSTRAP_RESAMPLES = 2000
DEFAULT_TUNING_ALPHA = 0.05

METRIC_KEYS: tuple[str, ...] = (
    "file_recall",
    "file_precision",
    "file_mrr",
    "file_ndcg",
    "symbol_recall",
    "symbol_precision",
    "symbol_mrr",
    "symbol_ndcg",
)


class EvalReportError(ValueError):
    """Báo cáo eval JSON không hợp lệ hoặc phiên bản không được hỗ trợ."""


def paired_bootstrap_ci(
    baseline_scores: list[float],
    candidate_scores: list[float],
    *,
    n_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
) -> dict[str, Any]:
    """Paired Bootstrap hai phía trên hiệu từng cặp d_i = candidate_i - baseline_i."""
    if len(baseline_scores) != len(candidate_scores):
        raise ValueError("Hai mảng điểm phải có cùng số phần tử")
    n = len(baseline_scores)
    if n == 0:
        return {
            "n": 0,
            "seed": seed,
            "mean_delta": None,
            "ci_low": None,
            "ci_high": None,
            "p_value": None,
        }

    diffs = [float(c) - float(b) for b, c in zip(baseline_scores, candidate_scores, strict=True)]
    obs_mean = math.fsum(diffs) / n
    centered = [d - obs_mean for d in diffs]

    resamples = max(1, int(n_resamples))
    rng = random.Random(seed)
    boot_means: list[float] = []
    extreme = 0
    abs_obs = abs(obs_mean)
    for _ in range(resamples):
        sample_idx = [rng.randrange(n) for _ in range(n)]
        sample_mean = math.fsum(diffs[i] for i in sample_idx) / n
        boot_means.append(sample_mean)
        null_mean = math.fsum(centered[i] for i in sample_idx) / n
        if abs(null_mean) >= abs_obs - 1e-12:
            extreme += 1

    boot_means.sort()
    lo_idx = max(0, int(0.025 * len(boot_means)))
    hi_idx = min(len(boot_means) - 1, int(0.975 * len(boot_means)))
    p_value = (extreme + 1) / (resamples + 1)
    return {
        "n": n,
        "seed": seed,
        "mean_delta": round(obs_mean, 6),
        "ci_low": round(boot_means[lo_idx], 6),
        "ci_high": round(boot_means[hi_idx], 6),
        "p_value": round(min(1.0, p_value), 6),
    }


def _normalize_query_key(text: str) -> str:
    return " ".join(str(text or "").strip().lower().split())


def _query_source_name(q: dict[str, Any]) -> str:
    return str(q.get("source") or q.get("project") or q.get("fixture") or "default").strip()


def validate_source_split(
    queries: list[dict[str, Any]],
    *,
    min_per_split: int = 20,
    required_sources: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Kiểm tra tách cứng `dev` vs `holdout` theo nguồn: >= min_per_split câu/split, 0 rò chéo."""
    dev_queries = [q for q in queries if q.get("split") == "dev"]
    holdout_queries = [q for q in queries if q.get("split") == "holdout"]
    other_splits = [q for q in queries if q.get("split") not in ("dev", "holdout")]
    if other_splits:
        raise ValueError("Dataset chứa split ngoài ('dev', 'holdout')")
    if len(dev_queries) < min_per_split or len(holdout_queries) < min_per_split:
        raise ValueError(
            f"Mỗi split dev/holdout cần tối thiểu {min_per_split} câu "
            f"(hiện có dev={len(dev_queries)}, holdout={len(holdout_queries)})"
        )

    all_sources = {_query_source_name(q) for q in queries}
    missing_sources = [src for src in required_sources if src not in all_sources]
    if missing_sources:
        raise ValueError(f"Thiếu nguồn dữ liệu bắt buộc trong dataset: {missing_sources}")

    dev_texts = {_normalize_query_key(str(q.get("query") or "")) for q in dev_queries}
    ho_texts = {_normalize_query_key(str(q.get("query") or "")) for q in holdout_queries}
    leaked_queries = sorted((dev_texts & ho_texts) - {""})

    dev_files = {
        (_query_source_name(q), str(f).replace("\\", "/"))
        for q in dev_queries
        for f in (q.get("expected_files") or [])
    }
    ho_files = {
        (_query_source_name(q), str(f).replace("\\", "/"))
        for q in holdout_queries
        for f in (q.get("expected_files") or [])
    }
    leaked_files = sorted(f"{src}:{path}" for src, path in (dev_files & ho_files))

    dev_units = {
        (_query_source_name(q), str(q["source_unit"]))
        for q in dev_queries
        if q.get("source_unit")
    }
    ho_units = {
        (_query_source_name(q), str(q["source_unit"]))
        for q in holdout_queries
        if q.get("source_unit")
    }
    leaked_units = sorted(f"{src}:{unit}" for src, unit in (dev_units & ho_units))

    if leaked_queries or leaked_files or leaked_units:
        raise ValueError(
            "Rò chéo dữ liệu giữa dev và holdout: "
            f"queries={leaked_queries[:3]}, files={leaked_files[:3]}, units={leaked_units[:3]}"
        )

    return {
        "valid": True,
        "dev_count": len(dev_queries),
        "holdout_count": len(holdout_queries),
        "sources": sorted(all_sources),
        "leaked_queries": [],
        "leaked_files": [],
        "leaked_units": [],
    }


def compute_denominator_summary(
    rows: list[dict[str, Any]],
    paired_flags: list[bool] | None = None,
) -> dict[str, int]:
    """Tính đầy đủ mẫu số (`total`, `labeled`, `paired`, `missing_label`, `error`, `timeout`)."""
    total = len(rows)
    error_count = sum(1 for r in rows if r.get("status") == "error")
    timeout_count = sum(1 for r in rows if r.get("status") == "timeout")
    missing_count = sum(1 for r in rows if r.get("status") == "missing_label")
    labeled_count = sum(1 for r in rows if r.get("file_recall") is not None or r.get("symbol_recall") is not None)
    if paired_flags is not None:
        paired_count = sum(1 for ok in paired_flags if ok)
    else:
        paired_count = sum(
            1
            for r in rows
            if r.get("status") == "ok" and (r.get("file_recall") is not None or r.get("symbol_recall") is not None)
        )
    return {
        "total_queries": total,
        "labeled_queries": labeled_count,
        "paired_queries": paired_count,
        "excluded_missing_label": missing_count,
        "error_queries": error_count,
        "timeout_queries": timeout_count,
    }


def evaluate_tuning_gate(
    holdout_baseline: dict[str, float | None],
    holdout_candidate: dict[str, float | None],
    holdout_comparison: dict[str, dict[str, Any]] | None,
    *,
    baseline_name: str = "baseline",
    candidate_name: str = "candidate",
    alpha: float = DEFAULT_TUNING_ALPHA,
) -> tuple[bool, str | None]:
    """Cổng duyệt tuning trên holdout: cấm tụt MRR/Recall@k và phải thắng thống kê."""
    base_mrr = holdout_baseline.get("file_mrr")
    cand_mrr = holdout_candidate.get("file_mrr")
    base_rec = holdout_baseline.get("file_recall")
    cand_rec = holdout_candidate.get("file_recall")

    if base_mrr is None or cand_mrr is None or base_rec is None or cand_rec is None:
        return (
            False,
            f"Hoãn có điều kiện: thiếu dữ liệu đo holdout (MRR hoặc Recall@k chưa đo) khi so `{candidate_name}` với `{baseline_name}`.",
        )
    if cand_mrr < base_mrr - 1e-9:
        return (
            False,
            f"Hoãn có điều kiện: `{candidate_name}` làm tụt MRR trên holdout "
            f"({cand_mrr:.4f} < {base_mrr:.4f}); giữ mặc định `{baseline_name}`.",
        )
    if cand_rec < base_rec - 1e-9:
        return (
            False,
            f"Hoãn có điều kiện: `{candidate_name}` làm tụt Recall@k trên holdout "
            f"({cand_rec:.4f} < {base_rec:.4f}); giữ mặc định `{baseline_name}`.",
        )

    comp = holdout_comparison or {}
    primary_metrics = ("file_mrr", "file_recall", "file_ndcg")
    has_sig_gain = False
    max_n = 0
    for metric in primary_metrics:
        stats = comp.get(metric) or {}
        n = int(stats.get("n") or 0)
        max_n = max(max_n, n)
        delta = stats.get("mean_delta")
        ci_low = stats.get("ci_low")
        p_val = stats.get("p_value")
        if (
            n > 0
            and isinstance(delta, (int, float))
            and isinstance(ci_low, (int, float))
            and isinstance(p_val, (int, float))
            and delta > 0.0
            and ci_low > 0.0
            and p_val < alpha
        ):
            has_sig_gain = True
            break

    if max_n == 0:
        return (
            False,
            f"Hoãn có điều kiện: không có cặp câu đo được trên holdout để kiểm định `{candidate_name}`.",
        )
    if not has_sig_gain:
        return (
            False,
            f"Hoãn có điều kiện: `{candidate_name}` chưa thắng có ý nghĩa thống kê trên holdout "
            f"(p >= {alpha} hoặc 95% CI cắt 0); giữ mặc định `{baseline_name}`.",
        )
    return True, None


def _avg_metric(rows: list[dict[str, Any]], key: str) -> float | None:
    vals = [float(r[key]) for r in rows if r.get(key) is not None]
    return round(math.fsum(vals) / len(vals), 4) if vals else None


def _avg_latency(rows: list[dict[str, Any]]) -> float | None:
    vals = [float(r["latency_ms"]) for r in rows if isinstance(r.get("latency_ms"), (int, float))]
    return round(math.fsum(vals) / len(vals), 3) if vals else None


def _sum_tokens(rows: list[dict[str, Any]]) -> int | None:
    vals = [int(r["tokens"]) for r in rows if isinstance(r.get("tokens"), int)]
    return sum(vals) if vals else None


def _row_status_for_pair(base_row: dict[str, Any], cand_row: dict[str, Any]) -> tuple[str, str | None, int | None]:
    for st in ("timeout", "error", "missing_label"):
        if base_row.get("status") == st or cand_row.get("status") == st:
            detail = cand_row.get("error_detail") or base_row.get("error_detail")
            return st, detail, None
    b_rank = base_row.get("first_file_rank")
    c_rank = cand_row.get("first_file_rank")
    if isinstance(b_rank, int) and isinstance(c_rank, int):
        delta = b_rank - c_rank
        if delta > 0:
            return "improved", None, delta
        if delta < 0:
            return "regressed", None, delta
        return "unchanged", None, 0
    b_mrr = base_row.get("file_mrr")
    c_mrr = cand_row.get("file_mrr")
    if isinstance(b_mrr, (int, float)) and isinstance(c_mrr, (int, float)):
        if c_mrr < b_mrr - 1e-9:
            return "regressed", None, -1
        if c_mrr > b_mrr + 1e-9:
            return "improved", None, 1
        return "unchanged", None, 0
    return "missing_label", None, None


def _split_bootstrap_ci(
    base_rows: list[dict[str, Any]],
    cand_rows: list[dict[str, Any]],
    *,
    n_resamples: int,
    seed: int,
) -> dict[str, dict[str, Any] | None]:
    out: dict[str, dict[str, Any] | None] = {}
    for metric in METRIC_KEYS:
        pairs = [
            (float(b[metric]), float(c[metric]))
            for b, c in zip(base_rows, cand_rows, strict=True)
            if b.get(metric) is not None and c.get(metric) is not None
        ]
        if not pairs:
            out[metric] = None
            continue
        stats = paired_bootstrap_ci(
            [p[0] for p in pairs],
            [p[1] for p in pairs],
            n_resamples=n_resamples,
            seed=seed,
        )
        out[metric] = {
            "low": stats["ci_low"],
            "high": stats["ci_high"],
            "p_value": stats["p_value"],
            "n": stats["n"],
            "seed": seed,
        }
    return out


def _build_split_entry(
    split_name: str,
    method: str,
    rows: list[dict[str, Any]],
    *,
    k: int,
    baseline_method: str | None = None,
    paired_flags: list[bool] | None = None,
    bootstrap_ci: dict[str, dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    return {
        "split": split_name,
        "method": method,
        **({"baseline_method": baseline_method} if baseline_method else {}),
        "recall_at_k": {
            str(k): _avg_metric(rows, "file_recall"),
            f"symbol_{k}": _avg_metric(rows, "symbol_recall"),
        },
        "ndcg_at_k": {
            str(k): _avg_metric(rows, "file_ndcg"),
            f"symbol_{k}": _avg_metric(rows, "symbol_ndcg"),
        },
        "mrr": _avg_metric(rows, "file_mrr"),
        "symbol_mrr": _avg_metric(rows, "symbol_mrr"),
        "avg_latency_ms": _avg_latency(rows),
        "total_tokens": _sum_tokens(rows),
        "denominators": compute_denominator_summary(rows, paired_flags=paired_flags),
        **({"bootstrap_ci_95": bootstrap_ci} if bootstrap_ci is not None else {}),
    }


def _collect_regressed_deltas(
    base_rows: list[dict[str, Any]],
    cand_rows: list[dict[str, Any]],
    split_name: str,
) -> list[dict[str, Any]]:
    deltas: list[dict[str, Any]] = []
    for b_row, c_row in zip(base_rows, cand_rows, strict=True):
        status, err_detail, rank_delta = _row_status_for_pair(b_row, c_row)
        if status in ("regressed", "error", "timeout", "missing_label"):
            deltas.append({
                "query_id": str(c_row.get("id") or b_row.get("id") or ""),
                "question": str(c_row.get("query") or b_row.get("query") or ""),
                "split": split_name,
                "baseline_rank": b_row.get("first_file_rank"),
                "candidate_rank": c_row.get("first_file_rank"),
                "rank_delta": rank_delta,
                "status": status,
                "error_detail": err_detail,
                "top_hit_ids": list(c_row.get("top_hit_ids") or [])[:5],
            })
    return deltas


def build_eval_summary_payload(
    per_strategy: dict[str, list[dict[str, Any]]],
    *,
    strategies: tuple[str, ...],
    k: int = 5,
    revision: str | None = None,
    model_version: str | None = None,
    created_at: int | None = None,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
    n_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
) -> dict[str, Any]:
    """Dựng payload chuẩn `EvalSummaryPayload` (`m5-extensions.ts`) từ kết quả từng câu hỏi."""
    splits_out: list[dict[str, Any]] = []
    comparisons_out: list[dict[str, Any]] = []

    base_name = strategies[0] if strategies else None
    cand_name = strategies[1] if len(strategies) >= 2 else None
    available_splits = [
        sp for sp in ("dev", "holdout")
        if any(r.get("split") == sp for rows in per_strategy.values() for r in rows)
    ]

    for sp in available_splits:
        if base_name and cand_name:
            b_rows = [r for r in per_strategy[base_name] if r.get("split") == sp]
            c_rows = [r for r in per_strategy[cand_name] if r.get("split") == sp]
            paired_flags = [
                b.get("file_recall") is not None
                and c.get("file_recall") is not None
                and b.get("status") == "ok"
                and c.get("status") == "ok"
                for b, c in zip(b_rows, c_rows, strict=True)
            ]
            ci_map = _split_bootstrap_ci(b_rows, c_rows, n_resamples=n_resamples, seed=seed)
            splits_out.append(_build_split_entry(sp, base_name, b_rows, k=k, paired_flags=paired_flags))
            splits_out.append(
                _build_split_entry(
                    sp,
                    cand_name,
                    c_rows,
                    k=k,
                    baseline_method=base_name,
                    paired_flags=paired_flags,
                    bootstrap_ci=ci_map,
                )
            )
            comparisons_out.append({
                "baseline": base_name,
                "candidate": cand_name,
                "split": sp,
                "regressed_queries": _collect_regressed_deltas(b_rows, c_rows, sp),
            })
        else:
            for strat in strategies:
                s_rows = [r for r in per_strategy[strat] if r.get("split") == sp]
                splits_out.append(_build_split_entry(sp, strat, s_rows, k=k))

    tuning_approved = False
    deferral_reason: str | None = None
    if base_name and cand_name:
        if "holdout" not in available_splits:
            deferral_reason = "Hoãn có điều kiện: thiếu tập holdout để thẩm định tuning."
        else:
            ho_base = [r for r in per_strategy[base_name] if r.get("split") == "holdout"]
            ho_cand = [r for r in per_strategy[cand_name] if r.get("split") == "holdout"]
            ho_base_agg = {m: _avg_metric(ho_base, m) for m in ("file_mrr", "file_recall", "file_ndcg")}
            ho_cand_agg = {m: _avg_metric(ho_cand, m) for m in ("file_mrr", "file_recall", "file_ndcg")}
            ho_comp: dict[str, dict[str, Any]] = {}
            for m in ("file_mrr", "file_recall", "file_ndcg"):
                pairs = [
                    (float(b[m]), float(c[m]))
                    for b, c in zip(ho_base, ho_cand, strict=True)
                    if b.get(m) is not None and c.get(m) is not None
                ]
                ho_comp[m] = paired_bootstrap_ci(
                    [p[0] for p in pairs],
                    [p[1] for p in pairs],
                    n_resamples=n_resamples,
                    seed=seed,
                )
            tuning_approved, deferral_reason = evaluate_tuning_gate(
                ho_base_agg,
                ho_cand_agg,
                ho_comp,
                baseline_name=base_name,
                candidate_name=cand_name,
            )
    else:
        deferral_reason = "Hoãn có điều kiện: chưa chạy so sánh cặp baseline vs candidate."

    return {
        "version": EVAL_SUMMARY_VERSION,
        "revision": revision,
        "model_version": model_version,
        "created_at": int(time.time()) if created_at is None else int(created_at),
        "k_values": [int(k)],
        "splits": splits_out,
        "comparisons": comparisons_out,
        "tuning_approved": tuning_approved,
        "deferral_reason": deferral_reason,
    }


def _redact_hit_id(hit_id: str, source: SourcePolicy) -> str | None:
    file_part = hit_id.split("::", 1)[0].split("#", 1)[0]
    if file_part and not source.allows(file_part):
        return None
    return hit_id


def sanitize_eval_summary(payload: dict[str, Any], source: SourcePolicy | None) -> dict[str, Any]:
    """Lọc các định danh tệp bị `SourcePolicy` chặn trước khi trả cho mô hình / UI."""
    if source is None:
        return payload
    cleaned = dict(payload)
    new_comparisons: list[dict[str, Any]] = []
    for comp in payload.get("comparisons") or []:
        new_comp = dict(comp)
        new_regs: list[dict[str, Any]] = []
        for reg in comp.get("regressed_queries") or []:
            item = dict(reg)
            raw_hits = item.get("top_hit_ids") or []
            item["top_hit_ids"] = [
                h for h in (_redact_hit_id(str(x), source) for x in raw_hits) if h is not None
            ]
            new_regs.append(item)
        new_comp["regressed_queries"] = new_regs
        new_comparisons.append(new_comp)
    cleaned["comparisons"] = new_comparisons
    return cleaned


_DENOMINATOR_KEYS: tuple[str, ...] = (
    "total_queries",
    "labeled_queries",
    "paired_queries",
    "excluded_missing_label",
    "error_queries",
    "timeout_queries",
)
_REQUIRED_DENOMINATOR_KEYS: tuple[str, ...] = (
    "total_queries",
    "labeled_queries",
    "paired_queries",
)


def _require_non_neg_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise EvalReportError(f"Trường `{field}` phải là số nguyên >= 0")
    return value


def _validate_metric_map(raw_map: Any, field: str) -> dict[str, float | None]:
    if not isinstance(raw_map, dict):
        raise EvalReportError(f"Báo cáo eval thiếu hoặc sai kiểu `{field}`")
    out: dict[str, float | None] = {}
    for k, v in raw_map.items():
        if v is None:
            out[str(k)] = None
        elif isinstance(v, bool) or not isinstance(v, (int, float)):
            raise EvalReportError(f"Giá trị `{field}[{k!r}]` không hợp lệ")
        else:
            out[str(k)] = float(v)
    return out


def _normalize_denominators(raw_den: Any, split_name: str) -> dict[str, int]:
    if not isinstance(raw_den, dict):
        raise EvalReportError(f"Split `{split_name}` thiếu trường `denominators` hợp lệ")
    for req_key in _REQUIRED_DENOMINATOR_KEYS:
        if req_key not in raw_den:
            raise EvalReportError(f"Split `{split_name}` thiếu `denominators.{req_key}`")
    return {
        key: _require_non_neg_int(raw_den.get(key, 0), f"denominators.{key}")
        for key in _DENOMINATOR_KEYS
    }


def _validate_split_item(item: Any) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise EvalReportError("Phần tử trong `splits` phải là đối tượng JSON")
    split_name = item.get("split")
    if split_name not in ("dev", "holdout"):
        raise EvalReportError(f"Giá trị `split` không hợp lệ: {split_name!r}")
    method = item.get("method")
    if not isinstance(method, str) or not method.strip():
        raise EvalReportError(f"Split `{split_name}` thiếu `method` hợp lệ")

    raw_mrr = item.get("mrr")
    if raw_mrr is not None and (isinstance(raw_mrr, bool) or not isinstance(raw_mrr, (int, float))):
        raise EvalReportError(f"Split `{split_name}` có giá trị `mrr` không hợp lệ")

    normalized = dict(item)
    normalized["split"] = split_name
    normalized["method"] = method.strip()
    normalized["recall_at_k"] = _validate_metric_map(item.get("recall_at_k"), f"splits[{split_name}].recall_at_k")
    normalized["ndcg_at_k"] = _validate_metric_map(item.get("ndcg_at_k"), f"splits[{split_name}].ndcg_at_k")
    normalized["mrr"] = float(raw_mrr) if raw_mrr is not None else None
    normalized["denominators"] = _normalize_denominators(item.get("denominators"), split_name)
    if "bootstrap_ci_95" in item and item["bootstrap_ci_95"] is not None and not isinstance(item["bootstrap_ci_95"], dict):
        raise EvalReportError(f"Split `{split_name}` có `bootstrap_ci_95` sai kiểu")
    return normalized


def _validate_comparisons(raw_comps: Any) -> list[dict[str, Any]]:
    if raw_comps is None:
        return []
    if not isinstance(raw_comps, list):
        raise EvalReportError("Trường `comparisons` phải là danh sách")
    out: list[dict[str, Any]] = []
    for comp in raw_comps:
        if not isinstance(comp, dict):
            raise EvalReportError("Phần tử trong `comparisons` phải là đối tượng JSON")
        regs = comp.get("regressed_queries", [])
        if not isinstance(regs, list) or any(not isinstance(r, dict) for r in regs):
            raise EvalReportError("Trường `regressed_queries` phải là danh sách đối tượng JSON")
        normalized = dict(comp)
        normalized["regressed_queries"] = [dict(r) for r in regs]
        out.append(normalized)
    return out


def _validate_and_normalize_report(summary: dict[str, Any], raw: dict[str, Any]) -> dict[str, Any]:
    version = str(summary.get("version") or raw.get("version") or "")
    if version not in SUPPORTED_REPORT_VERSIONS:
        raise EvalReportError(f"Phiên bản báo cáo eval không hỗ trợ: {version!r}")
    raw_splits = summary.get("splits")
    if not isinstance(raw_splits, list):
        raise EvalReportError("Báo cáo eval thiếu trường `splits`")

    raw_k_values = summary.get("k_values")
    if raw_k_values is None:
        fallback_k = raw.get("k", 5)
        if isinstance(fallback_k, bool) or not isinstance(fallback_k, int) or fallback_k < 1:
            raise EvalReportError("Báo cáo eval thiếu `k_values` hợp lệ")
        k_values = [fallback_k]
    else:
        if (
            not isinstance(raw_k_values, list)
            or not raw_k_values
            or any(isinstance(k, bool) or not isinstance(k, int) or k < 1 for k in raw_k_values)
        ):
            raise EvalReportError("Trường `k_values` phải là danh sách số nguyên >= 1")
        k_values = [int(k) for k in raw_k_values]

    tuning_approved = summary.get("tuning_approved", False)
    if not isinstance(tuning_approved, bool):
        raise EvalReportError("Trường `tuning_approved` phải là boolean")

    created_at = summary.get("created_at", 0)
    if isinstance(created_at, bool) or not isinstance(created_at, int) or created_at < 0:
        raise EvalReportError("Trường `created_at` phải là số nguyên >= 0")

    normalized = dict(summary)
    normalized["version"] = version
    normalized["k_values"] = k_values
    normalized["created_at"] = created_at
    normalized["tuning_approved"] = tuning_approved
    normalized["splits"] = [_validate_split_item(item) for item in raw_splits]
    normalized["comparisons"] = _validate_comparisons(summary.get("comparisons"))
    return normalized


def load_eval_report(path: Path, *, source: SourcePolicy | None = None) -> dict[str, Any]:
    """Đọc báo cáo eval JSON có phiên bản từ đĩa; kiểm tra version, chuẩn hóa `denominators` và lọc `SourcePolicy`."""
    target = Path(path)
    if not target.is_file():
        raise EvalReportError(f"Không thấy tệp báo cáo eval: {target.name}")
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise EvalReportError(f"Không đọc được JSON báo cáo eval: {exc}") from exc
    if not isinstance(raw, dict):
        raise EvalReportError("Báo cáo eval phải là đối tượng JSON")

    raw_summary = raw.get("eval_summary")
    if "eval_summary" in raw and not isinstance(raw_summary, dict):
        raise EvalReportError("Trường `eval_summary` phải là đối tượng JSON")
    summary: dict[str, Any] = raw_summary if isinstance(raw_summary, dict) else raw
    validated = _validate_and_normalize_report(summary, raw)
    return sanitize_eval_summary(validated, source)


def build_eval_stats_section(
    store: GraphStore,
    root: Path,
    *,
    data_dir: Path | None = None,
    report_path: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Cung cấp mục `eval` cho `graph_stats(sections=['eval'])` (chỉ đọc báo cáo có phiên bản)."""
    candidate = report_path
    if candidate is None and data_dir is not None:
        candidate = Path(data_dir) / "eval" / "latest_eval_summary.json"
    if candidate is not None and candidate.is_file():
        return load_eval_report(candidate, source=source)

    active_source = source or SourcePolicy(Path(root), store.last_exclude())
    _ = active_source
    last_run = store.last_completed_run()
    revision = last_run[1] if last_run else None
    return {
        "version": EVAL_SUMMARY_VERSION,
        "status": "not_run",
        "revision": revision,
        "model_version": None,
        "created_at": 0,
        "k_values": [5],
        "splits": [],
        "comparisons": [],
        "tuning_approved": False,
        "deferral_reason": "Hoãn có điều kiện: chưa có báo cáo đánh giá offline đã kiểm định.",
    }
