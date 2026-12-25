"""Bộ liên kết tĩnh xuyên tầng (2C, W2.6, W4.4, G010, 0 USD, tất định): HTTP client↔server, DI TypeScript/NestJS, Config & ORM, Framework Resolvers, Implementation Candidates."""
from nexgraph_engine.indexing.cross_layer.config_orm_linker import link_config_and_orm
from nexgraph_engine.indexing.cross_layer.di_resolver import enrich_di_bindings, extract_ts_nestjs_di_bindings
from nexgraph_engine.indexing.cross_layer.framework_resolvers import link_framework_patterns
from nexgraph_engine.indexing.cross_layer.http_linker import link_http_routes_in_store
from nexgraph_engine.indexing.cross_layer.implementation_resolver import (
    AritySpec,
    arity_compatible,
    find_implementation_candidates,
    implementation_neighbors_payload,
    parse_method_arity,
)

__all__ = [
    "AritySpec",
    "arity_compatible",
    "enrich_di_bindings",
    "extract_ts_nestjs_di_bindings",
    "find_implementation_candidates",
    "implementation_neighbors_payload",
    "link_config_and_orm",
    "link_framework_patterns",
    "link_http_routes_in_store",
    "parse_method_arity",
]
