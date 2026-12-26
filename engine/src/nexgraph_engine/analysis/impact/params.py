# Impact propagation weights and decay constants adapted from code-review-graph
# (https://github.com/tirth8205/code-review-graph, `code_review_graph/constants.py`,
# commit 29d8bd94312a02dc85b2f4e3e6c97ebe7e768fb8, MIT License, Copyright (c) 2026 Tirth Kanani;
# see `engine/third_party/code-review-graph/LICENSE` and `NOTICE`).
# Modified by NexGraph contributors, 2026.

"""Tham số lan truyền ảnh hưởng (spec §5.6). Tinh chỉnh bằng dữ liệu ở kế hoạch con 7; đây là nơi duy nhất chứa trọng số."""

WEIGHTS: dict[str, float] = {
    "CALLS": 1.0, "INHERITS": 0.9, "IMPLEMENTS": 0.9, "HTTP_CALLS": 0.85, "HANDLES": 0.85,
    "COMPOSES": 0.75, "NAVIGATES_TO": 0.7, "TESTED_BY": 0.7,
    "REFERENCES": 0.6, "USES_TYPE": 0.6, "IMPORTS": 0.5,
}
DECAY = 0.6
MAX_DEPTH = 2
MIN_SCORE = 0.2
MAX_IMPACTED = 200
MAX_CHANGED_NODES = 2000
MAX_FAN_IN = 1000
