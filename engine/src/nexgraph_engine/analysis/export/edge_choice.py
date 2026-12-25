"""Deterministic diagram-kind selection and edge/node budgeting utility (`G031 I02`).

Implements the shared `balanced` budget (9 nodes / 12 edges) and caps the
density of inferred/dashed edges so grounded evidence-backed edges are never
crowded out. Purely deterministic (0-LLM).
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

BALANCED_NODE_BUDGET = 9
BALANCED_EDGE_BUDGET = 12
MAX_INFERRED_EDGE_RATIO = 0.35

BUDGET_PRESETS: dict[str, tuple[int, int]] = {
    "compact": (6, 8),
    "balanced": (BALANCED_NODE_BUDGET, BALANCED_EDGE_BUDGET),
    "detailed": (15, 24),
}

VALID_DIAGRAM_KINDS: frozenset[str] = frozenset({
    "architecture",
    "sequence",
    "state",
    "erd",
    "investigation",
    "c4",
    "flowchart",
    "timeline",
    "story",
    "custom",
})

_SEQUENCE_RE_TERMS = (
    "sequence", "order", "step", "steps", "flow", "trace", "request", "lifecycle",
    "tuần tự", "trình tự", "thứ tự", "luồng", "bước", "truy vết", "quy trình",
)
_STATE_RE_TERMS = ("state", "transition", "status", "fsm", "trạng thái", "chuyển trạng thái")
_ERD_RE_TERMS = ("erd", "database", "schema", "table", "entity", "fk", "cơ sở dữ liệu", "bảng", "lược đồ")
_C4_RE_TERMS = ("c4", "container", "deployment", "context", "triển khai")
_INVESTIGATION_RE_TERMS = ("investigat", "debug", "error", "incident", "impact", "điều tra", "lỗi", "ảnh hưởng")
_ARCH_RE_TERMS = (
    "arch", "depend", "module", "layer", "component", "package", "structure",
    "kiến trúc", "phụ thuộc", "cấu trúc", "tầng", "khối",
)
_RELATION_BFS_TERMS = ("bfs", "neighbor", "neighbour", "relation", "quan hệ", "lân cận", "kết nối")


@dataclass(frozen=True)
class EdgeChoiceResult:
    nodes: tuple[dict[str, Any], ...]
    edges: tuple[dict[str, Any], ...]
    rejected_edges: tuple[dict[str, Any], ...]
    node_budget: int
    edge_budget: int
    inferred_count: int
    inferred_cap: int
    truncated: bool


def resolve_budget(
    preset: str = "balanced",
    *,
    node_budget: int | None = None,
    edge_budget: int | None = None,
) -> tuple[int, int]:
    """Return bounded `(node_budget, edge_budget)` defaulting to `balanced` (9 nodes / 12 edges)."""
    base_nodes, base_edges = BUDGET_PRESETS.get(preset, (BALANCED_NODE_BUDGET, BALANCED_EDGE_BUDGET))
    nb = base_nodes if node_budget is None else max(1, min(64, int(node_budget)))
    eb = base_edges if edge_budget is None else max(0, min(128, int(edge_budget)))
    return nb, eb


def choose_diagram_kind(
    intent: str = "",
    *,
    requested_kind: str | None = None,
    has_dependencies: bool = False,
    has_sequence: bool = False,
    has_bfs_only: bool = False,
    has_states: bool = False,
    has_erd: bool = False,
) -> str:
    """Deterministically choose the best `DiagramKind` for a question/intent and graph shape.

    Rules (G031 I02):
    - Explicit valid `requested_kind` wins.
    - Ordered execution / sequence questions pick `sequence`.
    - Dependency / structural questions pick `architecture`.
    - Pure BFS neighborhood / relation sets without explicit order or dependency hierarchy pick `flowchart`.
    """
    if requested_kind and requested_kind in VALID_DIAGRAM_KINDS:
        return requested_kind

    low = " ".join((intent or "").lower().split())
    if any(tok in low for tok in _ERD_RE_TERMS) or (has_erd and not low):
        return "erd"
    if any(tok in low for tok in _STATE_RE_TERMS) or (has_states and not low):
        return "state"
    if any(tok in low for tok in _SEQUENCE_RE_TERMS):
        return "sequence"
    if any(tok in low for tok in _INVESTIGATION_RE_TERMS):
        return "investigation"
    if any(tok in low for tok in _C4_RE_TERMS):
        return "c4"
    if any(tok in low for tok in _ARCH_RE_TERMS):
        return "architecture"
    if any(tok in low for tok in _RELATION_BFS_TERMS):
        return "flowchart"

    if has_sequence and not has_bfs_only:
        return "sequence"
    if has_dependencies and not has_bfs_only:
        return "architecture"
    if has_bfs_only:
        return "flowchart"
    return "architecture"


def select_diagram_budget(
    candidate_nodes: Sequence[dict[str, Any]],
    candidate_edges: Sequence[dict[str, Any]],
    *,
    node_budget: int = BALANCED_NODE_BUDGET,
    edge_budget: int = BALANCED_EDGE_BUDGET,
    max_inferred_ratio: float = MAX_INFERRED_EDGE_RATIO,
    allow_hypothesis: bool = False,
    focus_ids: frozenset[str] | set[str] | None = None,
) -> EdgeChoiceResult:
    """Select deterministic nodes and edges within `node_budget` / `edge_budget` and inferred density cap.

    - Ungrounded edges (`has_evidence is False`) are rejected into `rejected_edges` unless
      `allow_hypothesis=True` (in which case they remain marked `is_hypothesis=True` and count
      toward the inferred/dashed density cap).
    - Grounded (`EXTRACTED`) edges are always prioritized over inferred/dashed edges.
    """
    nb = max(1, int(node_budget))
    eb = max(0, int(edge_budget))
    ratio = max(0.0, min(1.0, float(max_inferred_ratio)))
    inferred_cap = max(0, int(eb * ratio)) if eb > 0 else 0
    if eb > 0 and ratio > 0 and inferred_cap == 0:
        inferred_cap = 1
    focus_set = set(focus_ids or ())

    # Deduplicate candidate nodes deterministically by `id`.
    node_by_id: dict[str, dict[str, Any]] = {}
    for raw_n in candidate_nodes:
        nid = str(raw_n.get("id") or "").strip()
        if not nid or nid in node_by_id:
            continue
        node_by_id[nid] = dict(raw_n)

    # Separate valid vs ungrounded edges.
    grounded_or_allowed: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    seen_edge_keys: set[tuple[str, str, str]] = set()

    def _edge_sort_key(e: dict[str, Any]) -> tuple[Any, ...]:
        has_ev = bool(e.get("has_evidence"))
        is_inf = bool(e.get("inferred")) or bool(e.get("is_hypothesis"))
        weight = int(e.get("weight") or 1)
        order = e.get("order")
        order_key = int(order) if isinstance(order, int) and not isinstance(order, bool) else 10**9
        return (
            0 if has_ev else 1,
            0 if not is_inf else 1,
            order_key,
            -weight,
            str(e.get("from") or ""),
            str(e.get("to") or ""),
            str(e.get("id") or ""),
        )

    for raw_e in sorted(candidate_edges, key=_edge_sort_key):
        src = str(raw_e.get("from") or "").strip()
        dst = str(raw_e.get("to") or "").strip()
        if not src or not dst or src == dst or src not in node_by_id or dst not in node_by_id:
            continue
        e = dict(raw_e)
        has_ev = bool(e.get("has_evidence"))
        if not has_ev:
            e["is_hypothesis"] = True
            e["inferred"] = True
            if not allow_hypothesis:
                rejected.append(e)
                continue
        else:
            e.setdefault("is_hypothesis", False)

        key = (src, dst, str(e.get("label") or ""))
        if key in seen_edge_keys:
            continue
        seen_edge_keys.add(key)
        grounded_or_allowed.append(e)

    # Score nodes by focus membership, grounded edge participation, and explicit priority.
    degree_score: dict[str, int] = {nid: 0 for nid in node_by_id}
    for e in grounded_or_allowed:
        bonus = 3 if e.get("has_evidence") and not e.get("inferred") else 1
        src, dst = str(e["from"]), str(e["to"])
        if src in focus_set or dst in focus_set:
            bonus += 5
        degree_score[src] = degree_score.get(src, 0) + bonus
        degree_score[dst] = degree_score.get(dst, 0) + bonus

    def _node_sort_key(nid: str) -> tuple[Any, ...]:
        n = node_by_id[nid]
        is_focus = nid in focus_set or str(n.get("source_node_id") or "") in focus_set
        priority = int(n.get("priority") or 0)
        return (
            0 if is_focus else 1,
            -degree_score.get(nid, 0),
            -priority,
            str(n.get("label") or nid),
            nid,
        )

    ordered_nids = sorted(node_by_id, key=_node_sort_key)
    selected_nids = ordered_nids[:nb]
    selected_nid_set = set(selected_nids)
    selected_nodes = tuple(node_by_id[nid] for nid in selected_nids)

    # Select edges within `eb` and `inferred_cap`.
    selected_edges: list[dict[str, Any]] = []
    inferred_count = 0
    truncated = len(ordered_nids) > nb

    for e in grounded_or_allowed:
        if str(e["from"]) not in selected_nid_set or str(e["to"]) not in selected_nid_set:
            truncated = True
            continue
        is_dashed = bool(e.get("inferred")) or bool(e.get("is_hypothesis"))
        if is_dashed and inferred_count >= inferred_cap:
            e_rej = dict(e)
            rejected.append(e_rej)
            truncated = True
            continue
        if len(selected_edges) >= eb:
            truncated = True
            continue
        selected_edges.append(e)
        if is_dashed:
            inferred_count += 1

    return EdgeChoiceResult(
        nodes=selected_nodes,
        edges=tuple(selected_edges),
        rejected_edges=tuple(rejected),
        node_budget=nb,
        edge_budget=eb,
        inferred_count=inferred_count,
        inferred_cap=inferred_cap,
        truncated=truncated,
    )
