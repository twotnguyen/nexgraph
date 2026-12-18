"""Tương thích: SourcePolicy đã chuyển sang `analysis.policy` để tránh vòng package query ↔ semantic_search."""
from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, protected_source, safe_project_path

__all__ = ["MAX_MODEL_SOURCE_BYTES", "SourcePolicy", "protected_source", "safe_project_path"]
