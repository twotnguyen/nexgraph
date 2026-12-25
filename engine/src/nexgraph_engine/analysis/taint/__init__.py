"""Phân tích dòng dữ liệu taint, cắt lát mã theo CFG và mô phỏng what-if (G028 F01–F03)."""
from nexgraph_engine.analysis.taint.cfg import (
    BasicBlock,
    CfgEdge,
    FunctionUnit,
    parse_file_functions,
    slice_taint,
)
from nexgraph_engine.analysis.taint.intra import BindingTaint, TaintSpec, analyze_function_intra
from nexgraph_engine.analysis.taint.simulate import (
    matches_rule_signature,
    parse_rule_signature,
    simulate_taint,
)
from nexgraph_engine.analysis.taint.summary import trace_taint

__all__ = [
    "BasicBlock",
    "BindingTaint",
    "CfgEdge",
    "FunctionUnit",
    "TaintSpec",
    "analyze_function_intra",
    "matches_rule_signature",
    "parse_file_functions",
    "parse_rule_signature",
    "simulate_taint",
    "slice_taint",
    "trace_taint",
]
