"""Bộ phân tích cú pháp Pascal/Delphi viết mới hoàn toàn (clean-room, Apache-2.0)."""
from __future__ import annotations

from nexgraph_engine.indexing.pascal.parser import (
    PASCAL_EXTENSIONS,
    Token,
    extract_pascal,
    tokenize,
)

__all__ = ["PASCAL_EXTENSIONS", "Token", "extract_pascal", "tokenize"]
