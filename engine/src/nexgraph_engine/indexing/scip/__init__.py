"""Đọc streaming định dạng SCIP nhị phân và áp overlay lên đồ thị đã dựng."""
from nexgraph_engine.indexing.scip.overlay import ScipOverlayStats, apply_scip_overlay
from nexgraph_engine.indexing.scip.proto_reader import (
    MAX_DOCUMENT_BYTES,
    Document,
    Occurrence,
    ScipDocument,
    ScipOccurrence,
    ScipSymbol,
    SymbolInfo,
    iter_documents,
    parse_symbol,
)

__all__ = [
    "MAX_DOCUMENT_BYTES",
    "Document",
    "Occurrence",
    "ScipDocument",
    "ScipOccurrence",
    "ScipOverlayStats",
    "ScipSymbol",
    "SymbolInfo",
    "apply_scip_overlay",
    "iter_documents",
    "parse_symbol",
]
