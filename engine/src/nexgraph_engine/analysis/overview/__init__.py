"""Hồ sơ tổng quan dự án (Overview): danh tính, ngôn ngữ/LOC, điểm sức khỏe, điểm bắt đầu và thẻ xem trước."""
from nexgraph_engine.analysis.overview.profile import MAX_LOC_FILE_BYTES, build_overview

__all__ = ["MAX_LOC_FILE_BYTES", "build_overview"]
