"""AI Upgrade Advisor: thu thập tín hiệu định lượng từ đồ thị, chấm điểm sức khỏe 4 trục và sinh gợi ý nền 3 cấp độ."""
from __future__ import annotations

from nexgraph_engine.analysis.advisor.signals import (
    InvalidScopeError,
    UnknownScopeError,
    collect_advisor_signals,
    parse_scope,
)

__all__ = [
    "InvalidScopeError",
    "UnknownScopeError",
    "collect_advisor_signals",
    "parse_scope",
]
