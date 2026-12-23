"""Đọc lại tệp nguồn bằng tree-sitter để lấy span, chữ ký và loại nút (NG-IMP-2).

Logic phân tích dùng chung tại `nexgraph_engine.indexing.index.spans`.
"""
from __future__ import annotations

from nexgraph_engine.indexing.index.spans import Span, bytes_spans, file_spans

__all__ = ["Span", "bytes_spans", "file_spans"]
