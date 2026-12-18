"""Reciprocal Rank Fusion dùng chung cho query và semantic_search (tránh vòng package)."""
from __future__ import annotations


def rrf(lists: dict[str, list[str]], weights: dict[str, float], k: int = 60) -> list[tuple[str, float, list[str]]]:
    score: dict[str, float] = {}
    why: dict[str, list[str]] = {}
    for name, ids in lists.items():
        for rank, nid in enumerate(ids, start=1):
            score[nid] = score.get(nid, 0.0) + weights[name] / (k + rank)
            why.setdefault(nid, []).append(name)
    return sorted(((i, s, why[i]) for i, s in score.items()), key=lambda t: (-t[1], t[0]))
