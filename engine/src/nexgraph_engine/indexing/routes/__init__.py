"""Phát hiện và chuẩn hoá tuyến HTTP client/server xuyên tầng (W2.6, 0 USD, tất định)."""
from nexgraph_engine.indexing.routes.canonical import CanonicalRoute, canonicalize_path, canonicalize_route, join_route_prefix
from nexgraph_engine.indexing.routes.client_http import HttpCallSite, extract_client_http_calls
from nexgraph_engine.indexing.routes.server_http import HttpRouteHandler, extract_server_http_routes

__all__ = [
    "CanonicalRoute",
    "HttpCallSite",
    "HttpRouteHandler",
    "canonicalize_path",
    "canonicalize_route",
    "extract_client_http_calls",
    "extract_server_http_routes",
    "join_route_prefix",
]
