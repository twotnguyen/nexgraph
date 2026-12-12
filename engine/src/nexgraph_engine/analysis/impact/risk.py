"""Clean-room 4-tier impact risk classification with explicit unused-axis reporting."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from typing import Literal

from nexgraph_engine.analysis.impact.analyze import ImpactReport

RiskLevel = Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]
_CHUNK = 400


@dataclass(frozen=True)
class RiskSummary:
    level: RiskLevel
    direct: int
    impacted: int
    flows: int
    modules: int
    unused_axes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, object]:
        return {
            "level": self.level,
            "direct": self.direct,
            "impacted": self.impacted,
            "flows": self.flows,
            "modules": self.modules,
            "unused_axes": list(self.unused_axes),
        }


def _module_of(path: str | None) -> str | None:
    if not path:
        return None
    norm = path.strip("/")
    if not norm:
        return None
    parts = norm.split("/")
    if len(parts) == 1:
        return parts[0]
    if parts[0] in ("src", "lib", "app", "apps", "packages") and len(parts) >= 2:
        return f"{parts[0]}/{parts[1]}"
    return parts[0]


def _affected_flow_count(conn: sqlite3.Connection, node_ids: list[str]) -> tuple[int, bool]:
    """Return (affected_flow_count, has_any_flows_in_db)."""
    total_flows = int(conn.execute("SELECT count(*) FROM luong").fetchone()[0])
    if total_flows == 0:
        return 0, False
    if not node_ids:
        return 0, True
    flow_ids: set[int] = set()
    for i in range(0, len(node_ids), _CHUNK):
        chunk = node_ids[i : i + _CHUNK]
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT DISTINCT b.ma_luong FROM buoc_luong b"
            " JOIN nut n ON n.ma_nut = b.ma_nut"
            f" WHERE n.id_nut IN ({marks})",
            chunk,
        ):
            flow_ids.add(int(r[0]))
    return len(flow_ids), True


def _has_test_coverage_data(conn: sqlite3.Connection) -> bool:
    row = conn.execute(
        "SELECT EXISTS (SELECT 1 FROM nut WHERE la_kiem_thu = 1 LIMIT 1)"
        " OR EXISTS (SELECT 1 FROM canh WHERE loai_canh = 'TESTED_BY' LIMIT 1)"
    ).fetchone()
    return bool(row and row[0])


def summarize_risk(
    conn: sqlite3.Connection,
    report: ImpactReport,
    *,
    has_git: bool = True,
) -> RiskSummary:
    """Classify blast radius into 4 deterministic tiers without hiding missing signals."""
    direct = len(report.changed_nodes)
    impacted = len(report.impacted)

    all_ids = sorted({n.id for n in report.changed_nodes} | {i.node.id for i in report.impacted})
    flows, has_flows = _affected_flow_count(conn, all_ids)
    has_tests = _has_test_coverage_data(conn)

    modules_set: set[str] = set()
    for n in report.changed_nodes:
        mod = _module_of(n.file)
        if mod:
            modules_set.add(mod)
    for item in report.impacted:
        mod = _module_of(item.node.file)
        if mod:
            modules_set.add(mod)
    modules = len(modules_set)

    unused_axes: list[str] = []
    if not has_flows:
        unused_axes.append("no_flows")
    if not has_tests:
        unused_axes.append("no_tests")
    if not has_git:
        unused_axes.append("no_git")

    gaps = len(report.test_gaps) if has_tests else 0

    if (
        impacted >= 30
        or flows >= 5
        or modules >= 6
        or (direct >= 15 and impacted >= 15)
        or (gaps >= 5 and impacted >= 10)
    ):
        level: RiskLevel = "CRITICAL"
    elif impacted >= 12 or flows >= 3 or modules >= 4 or (gaps >= 3 and impacted >= 5):
        level = "HIGH"
    elif impacted >= 3 or flows >= 1 or modules >= 2 or direct >= 3 or gaps >= 1:
        level = "MEDIUM"
    else:
        level = "LOW"

    return RiskSummary(
        level=level,
        direct=direct,
        impacted=impacted,
        flows=flows,
        modules=modules,
        unused_axes=unused_axes,
    )
