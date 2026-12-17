"""Quét hạ tầng, CI/CD và biến môi trường an toàn (tuyệt đối không đọc `.env` thật)."""
from nexgraph_engine.analysis.infra.scanner import build_infra_config

__all__ = ["build_infra_config"]
