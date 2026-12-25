"""Reciprocal Rank Fusion dùng chung cho query và semantic_search (tránh vòng package)."""
from __future__ import annotations

import math
import re
from typing import Any

from nexgraph_engine.core.text.keywords import split_identifier
from nexgraph_engine.core.text.terms import fold, has_vietnamese

_KIND_SUFFIX_RE = re.compile(
    r"#(?:file|class|function|method|module|test|widget|screen|route|document|concept|type|variable|table|resource|config_key|mixin|enum|extension|package|directory|repository)$"
)
DEFAULT_HUB_THRESHOLD = 20


def rrf(lists: dict[str, list[str]], weights: dict[str, float], k: int = 60) -> list[tuple[str, float, list[str]]]:
    score: dict[str, float] = {}
    why: dict[str, list[str]] = {}
    for name, ids in lists.items():
        for rank, nid in enumerate(ids, start=1):
            score[nid] = score.get(nid, 0.0) + weights[name] / (k + rank)
            why.setdefault(nid, []).append(name)
    return sorted(((i, s, why[i]) for i, s in score.items()), key=lambda t: (-t[1], t[0]))


def rrf_explain(
    lists: dict[str, list[str]],
    weights: dict[str, float],
    k: int = 60,
    *,
    adjustments: dict[str, dict[str, float]] | None = None,
) -> list[dict[str, Any]]:
    """Hợp nhất RRF kèm thứ hạng từng nguồn, đóng góp `weight/(k+rank)`, lý do và khoá hoà điểm."""
    ranks_by_id: dict[str, dict[str, int]] = {}
    contrib_parts: dict[str, list[float]] = {}
    contrib_map: dict[str, dict[str, float]] = {}
    reasons_by_id: dict[str, list[str]] = {}

    for name, ids in lists.items():
        w = float(weights.get(name, 0.0))
        if not ids or w <= 0.0:
            continue
        seen_in_source: set[str] = set()
        for rank, nid in enumerate(ids, start=1):
            if nid in seen_in_source:
                continue
            seen_in_source.add(nid)
            part = w / (k + rank)
            ranks_by_id.setdefault(nid, {})[name] = rank
            contrib_parts.setdefault(nid, []).append(part)
            contrib_map.setdefault(nid, {})[name] = round(part, 6)
            reasons_by_id.setdefault(nid, []).append(name)

    rows: list[dict[str, Any]] = []
    for nid, parts in contrib_parts.items():
        base = math.fsum(parts)
        adj = dict((adjustments or {}).get(nid) or {})
        adj_sum = math.fsum(adj.values()) if adj else 0.0
        total = round(base + adj_sum, 6)
        entry: dict[str, Any] = {
            "id": nid,
            "score": total,
            "rrf_score": round(base, 6),
            "reasons": reasons_by_id[nid],
            "ranks": ranks_by_id[nid],
            "contributions": contrib_map[nid],
            "tie_breaker": {"rule": "id_asc", "id": nid},
        }
        if adj:
            entry["adjustments"] = {key: round(val, 6) for key, val in adj.items()}
        rows.append(entry)

    rows.sort(key=lambda item: (-item["score"], item["id"]))
    return rows


def _contains_contiguous(haystack: list[str], needle: list[str]) -> bool:
    if not needle or len(needle) > len(haystack):
        return False
    width = len(needle)
    return any(haystack[i:i + width] == needle for i in range(len(haystack) - width + 1))


def compound_match_boost(query: str, label: str, qualified_name: str = "") -> tuple[float, list[str]]:
    """Tăng điểm khi truy vấn nhiều từ khớp liền kề hoặc ghép định danh (`"selection report"` -> `SelectionReport`)."""
    raw_q = [tok for tok in split_identifier(query or "") if tok]
    if not raw_q:
        return 0.0, []
    q_folded = [fold(tok) for tok in raw_q if fold(tok)]
    if not q_folded:
        return 0.0, []

    raw_label = [tok for tok in split_identifier(label or "") if tok]
    l_folded = [fold(tok) for tok in raw_label if fold(tok)]
    cleaned_qname = _KIND_SUFFIX_RE.sub("", qualified_name or "")
    qname_folded = [fold(tok) for tok in split_identifier(cleaned_qname) if fold(tok)]

    boost = 0.0
    reasons: list[str] = []

    if len(q_folded) == 1:
        if l_folded == q_folded:
            boost += 0.5
            reasons.append("exact_label")
            if has_vietnamese(query) and raw_label == raw_q:
                boost += 0.2
                reasons.append("exact_diacritic")
        return round(boost, 6), reasons

    q_joined = "".join(q_folded)
    l_joined = "".join(l_folded)
    if l_folded == q_folded or (q_joined and l_joined == q_joined):
        boost += 2.5
        reasons.append("exact_compound_label")
    elif _contains_contiguous(l_folded, q_folded):
        boost += 1.5
        reasons.append("adjacent_compound_label")
    else:
        bigram_hits = sum(
            1 for idx in range(len(q_folded) - 1)
            if _contains_contiguous(l_folded, q_folded[idx:idx + 2])
        )
        if bigram_hits > 0:
            boost += min(1.4, 0.8 * bigram_hits)
            reasons.append("adjacent_bigram_label")
        elif all(tok in l_folded for tok in q_folded):
            boost += 0.4
            reasons.append("all_tokens_label")

    if not reasons and qname_folded and _contains_contiguous(qname_folded, q_folded):
        boost += 0.6
        reasons.append("adjacent_compound_qname")

    if boost > 0.0 and has_vietnamese(query) and _contains_contiguous(raw_label, raw_q):
        boost += 0.25
        reasons.append("exact_diacritic")

    return round(boost, 6), reasons


def hub_bias_multiplier(degree: int, *, threshold: int = DEFAULT_HUB_THRESHOLD) -> float:
    """Hệ số giảm thiên lệch nút hub có bậc cạnh >= `threshold` (nút thường giữ 1.0)."""
    if degree < threshold:
        return 1.0
    ratio = max(1.0, degree / max(1.0, threshold / 2.0))
    return 1.0 / (1.0 + 0.12 * math.log2(ratio))


def hub_bias_penalty(score: float, degree: int, *, threshold: int = DEFAULT_HUB_THRESHOLD) -> tuple[float, float]:
    """Áp phạt hub tỷ lệ theo điểm hiện có; trả `(adjusted_score, penalty_amount)`."""
    if degree < threshold or score <= 0.0:
        return round(score, 6), 0.0
    mult = hub_bias_multiplier(degree, threshold=threshold)
    adjusted = round(score * mult, 6)
    penalty = round(max(0.0, score - adjusted), 6)
    return adjusted, penalty
