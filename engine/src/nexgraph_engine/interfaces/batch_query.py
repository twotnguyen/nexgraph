"""Truy vấn gộp chỉ đọc theo kế hoạch khai báo (`G041` / `D06`, `READ_ONLY`, phạm vi 1 dự án).

Đặt tại tầng `interfaces` để gọi trực tiếp các hàm phân tích `analysis.*` dùng chung
giữa HTTP và MCP mà không tạo vòng phụ thuộc giữa các subpackage `analysis.*`.
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from collections.abc import Callable, Collection
from contextlib import closing
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis import memory
from nexgraph_engine.analysis.arch.atlas import build_atlas
from nexgraph_engine.analysis.arch.builder import (
    ARCH_VIEWS,
    UnknownBlock,
    _focus_to_canonical,
    build_architecture_projection,
)
from nexgraph_engine.analysis.c4.builder import build_c4
from nexgraph_engine.analysis.export.diagram_ir import build_architecture_story
from nexgraph_engine.analysis.flows.query import trace_flow_data
from nexgraph_engine.analysis.impact.analyze import impact_for_anchor
from nexgraph_engine.analysis.impact.signature import incompatible_calls_for_pks
from nexgraph_engine.analysis.infra.scanner import build_deployment_view
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.analysis.query.affected import parse_relation_filter
from nexgraph_engine.analysis.query.context import resolve_symbol_profile
from nexgraph_engine.analysis.query.contracts import (
    architecture_json,
    changes_json,
    get_node_json,
    neighbors_json,
    node_json,
    parse_edge_types,
    search_json,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.paths import impact_of
from nexgraph_engine.analysis.routes.catalog import list_routes as list_routes_catalog
from nexgraph_engine.analysis.screens.builder import list_screens as list_screens_view
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_STEPS = 10
DEFAULT_TOKEN_BUDGET = 65_536
MAX_TOKEN_BUDGET = 524_288
DEFAULT_BYTE_BUDGET = 262_144
MAX_BYTE_BUDGET = 2_097_152
MAX_STEP_LIMIT = 2000
MAX_REF_FANOUT = 10

BATCH_QUERY_WHITELIST: frozenset[str] = frozenset({
    "search",
    "get_node",
    "get_neighbors",
    "get_impact",
    "trace_flow",
    "list_routes",
    "list_screens",
    "get_architecture",
    "recall",
})

_FORBIDDEN_PARAM_KEYS: frozenset[str] = frozenset({
    "cypher",
    "sql",
    "script",
    "code",
    "eval",
    "expr",
    "expression",
    "command",
    "cmd",
    "shell",
    "project_path",
    "repository",
    "repositories",
    "global_graph",
})

_REF_FIELD_RE = re.compile(r"^[A-Za-z0-9_.\[\]\->=*]{1,128}$")
_DEFAULT_TARGET_PARAM: dict[str, str] = {
    "get_node": "node_id",
    "get_neighbors": "node_id",
    "get_impact": "node_id",
    "trace_flow": "entry",
    "get_architecture": "parent",
    "recall": "node_id",
    "search": "query",
    "list_routes": "query",
    "list_screens": "lang",
}
_TRIM_LIST_KEYS: dict[str, tuple[str, ...]] = {
    "get_neighbors": ("nodes", "edges"),
    "get_impact": ("impacted", "tests", "test_gaps"),
    "trace_flow": ("steps", "boundaries"),
    "list_routes": ("routes", "unmatched_calls"),
    "list_screens": ("screens", "navigations"),
    "get_architecture": ("blocks", "links", "nodes", "edges"),
    "recall": ("items", "memories", "annotations", "lessons"),
}

AudienceMode = Literal["model", "ui"]


def _json_bytes(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _estimate_tokens(byte_count: int) -> int:
    return max(1, byte_count // 4) if byte_count > 0 else 0


def _is_positive_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val >= 1


def _validate_budgets(req: dict[str, Any]) -> tuple[int, int, int]:
    raw_max_steps = req.get("max_steps")
    if raw_max_steps is not None:
        if not _is_positive_int(raw_max_steps) or raw_max_steps > MAX_STEPS:
            raise ApiError(400, "bad_param", f"max_steps phải là số nguyên trong [1, {MAX_STEPS}]")
        max_steps = int(raw_max_steps)
    else:
        max_steps = MAX_STEPS

    raw_tok = req.get("token_budget")
    if raw_tok is not None:
        if not _is_positive_int(raw_tok) or raw_tok > MAX_TOKEN_BUDGET:
            raise ApiError(400, "bad_param", f"token_budget phải là số nguyên trong [1, {MAX_TOKEN_BUDGET}]")
        token_budget = int(raw_tok)
    else:
        token_budget = DEFAULT_TOKEN_BUDGET

    raw_bytes = req.get("byte_budget")
    if raw_bytes is not None:
        if not _is_positive_int(raw_bytes) or raw_bytes > MAX_BYTE_BUDGET:
            raise ApiError(400, "bad_param", f"byte_budget phải là số nguyên trong [1, {MAX_BYTE_BUDGET}]")
        byte_budget = int(raw_bytes)
    else:
        byte_budget = DEFAULT_BYTE_BUDGET

    return max_steps, token_budget, byte_budget


def _validate_step_params(params: Any, step_id: str) -> dict[str, Any]:
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise ApiError(400, "bad_param", f"params của bước {step_id!r} phải là object")
    clean: dict[str, Any] = {}
    for k, v in params.items():
        if not isinstance(k, str) or not k.strip():
            raise ApiError(400, "bad_param", f"Tên tham số không hợp lệ ở bước {step_id!r}")
        low = k.strip().lower()
        if low in _FORBIDDEN_PARAM_KEYS:
            raise ApiError(
                400,
                "forbidden_param",
                f"Tham số {k!r} bị cấm trong batch_query (chỉ đọc, 1 dự án, không script/SQL/Cypher)",
            )
        clean[k] = v
    return clean


def _validate_dependencies(steps: list[dict[str, Any]]) -> None:
    index_by_id = {st["id"]: idx for idx, st in enumerate(steps)}
    deps: dict[str, str | None] = {st["id"]: st["depends_on"] for st in steps}

    for sid, dep in deps.items():
        if dep is None:
            continue
        if dep == sid:
            raise ApiError(400, "bad_param", f"Bước {sid!r} không thể tự phụ thuộc chính nó")
        if dep not in index_by_id:
            raise ApiError(400, "bad_param", f"Bước {sid!r} tham chiếu depends_on không tồn tại: {dep!r}")

    state: dict[str, int] = {}

    def dfs(node: str) -> None:
        st = state.get(node, 0)
        if st == 1:
            raise ApiError(400, "bad_param", f"Phát hiện chu trình phụ thuộc liên quan đến bước {node!r}")
        if st == 2:
            return
        state[node] = 1
        nxt = deps.get(node)
        if nxt is not None:
            dfs(nxt)
        state[node] = 2

    for sid in index_by_id:
        dfs(sid)

    for idx, st in enumerate(steps):
        dep = st["depends_on"]
        if dep is not None and index_by_id[dep] >= idx:
            raise ApiError(400, "bad_param", f"Bước {st['id']!r} phải đứng sau bước phụ thuộc {dep!r}")


def validate_batch_request(request: dict[str, Any]) -> tuple[list[dict[str, Any]], int, int, int]:
    """Kiểm tra chặt chẽ toàn bộ kế hoạch `batch_query` trước khi thực thi (fail-closed)."""
    if not isinstance(request, dict):
        raise ApiError(400, "bad_param", "Yêu cầu batch_query phải là JSON object")
    max_steps, token_budget, byte_budget = _validate_budgets(request)
    raw_steps = request.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        raise ApiError(400, "bad_param", "steps phải là danh sách không rỗng")
    if len(raw_steps) > max_steps:
        raise ApiError(400, "bad_param", f"Số bước ({len(raw_steps)}) vượt quá giới hạn tối đa {max_steps}")

    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, raw in enumerate(raw_steps):
        if not isinstance(raw, dict):
            raise ApiError(400, "bad_param", f"Bước #{idx + 1} phải là object")
        sid = raw.get("id")
        if not isinstance(sid, str) or not sid.strip() or len(sid) > 128:
            raise ApiError(400, "bad_param", f"id của bước #{idx + 1} không hợp lệ")
        sid = sid.strip()
        if sid in seen_ids:
            raise ApiError(400, "bad_param", f"Trùng id bước trong batch_query: {sid!r}")
        seen_ids.add(sid)

        raw_tool = raw.get("tool")
        if not isinstance(raw_tool, str) or not raw_tool.strip():
            raise ApiError(400, "bad_param", f"Thiếu tên tool ở bước {sid!r}")
        tool = raw_tool.strip()
        if tool == "batch_query" or tool.lower() in ("batch", "nexgraph_batch_query"):
            raise ApiError(400, "forbidden_tool", "Cấm gọi lồng batch_query (không cho phép đệ quy)")
        if tool not in BATCH_QUERY_WHITELIST:
            raise ApiError(400, "forbidden_tool", f"Tool {tool!r} không nằm trong whitelist READ_ONLY của batch_query")

        params = _validate_step_params(raw.get("params"), sid)

        raw_limit = raw.get("limit")
        step_limit: int | None = None
        if raw_limit is not None:
            if not _is_positive_int(raw_limit) or raw_limit > MAX_STEP_LIMIT:
                raise ApiError(400, "bad_param", f"limit ở bước {sid!r} phải thuộc [1, {MAX_STEP_LIMIT}]")
            step_limit = int(raw_limit)

        raw_dep = raw.get("depends_on")
        dep: str | None = None
        if raw_dep is not None:
            if not isinstance(raw_dep, str) or not raw_dep.strip():
                raise ApiError(400, "bad_param", f"depends_on ở bước {sid!r} không hợp lệ")
            dep = raw_dep.strip()

        raw_ref = raw.get("ref_field")
        ref_field: str | None = None
        if raw_ref is not None:
            if dep is None:
                raise ApiError(400, "bad_param", f"ref_field ở bước {sid!r} yêu cầu có depends_on")
            if not isinstance(raw_ref, str) or not _REF_FIELD_RE.match(raw_ref.strip()) or ".." in raw_ref:
                raise ApiError(400, "bad_param", f"ref_field ở bước {sid!r} không hợp lệ")
            ref_field = raw_ref.strip()

        normalized.append({
            "id": sid,
            "tool": tool,
            "params": params,
            "depends_on": dep,
            "ref_field": ref_field,
            "limit": step_limit,
        })

    _validate_dependencies(normalized)
    return normalized, token_budget, byte_budget, max_steps


def _parse_path_tokens(path: str) -> list[str | int]:
    tokens: list[str | int] = []
    for seg in path.split("."):
        if not seg:
            continue
        while "[" in seg:
            head, rest = seg.split("[", 1)
            if head:
                tokens.append(head)
            if "]" not in rest:
                raise ValueError(f"Cú pháp chỉ mục không hợp lệ: {path}")
            idx_str, tail = rest.split("]", 1)
            if idx_str == "*":
                tokens.append("*")
            else:
                tokens.append(int(idx_str))
            seg = tail
        if seg:
            tokens.append(seg)
    return tokens


def _walk_path(obj: Any, tokens: list[str | int]) -> Any:
    cur = obj
    for idx, tok in enumerate(tokens):
        if tok == "*":
            if not isinstance(cur, list):
                return []
            rem = tokens[idx + 1:]
            vals: list[Any] = []
            for el in cur:
                sub = _walk_path(el, rem)
                if isinstance(sub, list):
                    vals.extend(sub)
                elif sub is not None:
                    vals.append(sub)
            return vals[:MAX_REF_FANOUT]
        if isinstance(tok, int):
            if not isinstance(cur, list) or tok < 0 or tok >= len(cur):
                return None
            cur = cur[tok]
        elif isinstance(cur, dict):
            cur = cur.get(tok)
        else:
            return None
        if cur is None:
            return None
    return cur


def _extract_neighbor_ids(dep_res: dict[str, Any], dep_step: dict[str, Any]) -> list[str]:
    items = dep_res.get("items") or []
    if not items or not isinstance(items[0], dict):
        return []
    seed_raw = dep_step["params"].get("node_id") or dep_step["params"].get("id") or dep_step["params"].get("label")
    seeds = set(seed_raw) if isinstance(seed_raw, list) else ({str(seed_raw)} if seed_raw else set())
    out: list[str] = []
    for node in items[0].get("nodes") or []:
        if isinstance(node, dict):
            nid = node.get("id")
            if isinstance(nid, str) and nid and nid not in seeds and nid not in out:
                out.append(nid)
                if len(out) >= MAX_REF_FANOUT:
                    break
    return out


def _default_ref_for_tool(dep_tool: str) -> str:
    defaults = {
        "search": "node.id",
        "get_node": "id",
        "get_neighbors": "neighbor_ids",
        "get_impact": "impacted[0].node.id",
        "trace_flow": "steps[0].node_id",
        "list_routes": "routes[0].handler_id",
        "list_screens": "screens[0].id",
        "get_architecture": "blocks[0].id",
        "recall": "items[0].node_id",
    }
    return defaults.get(dep_tool, "id")


def _resolve_step_reference(
    step: dict[str, Any],
    results_by_id: dict[str, dict[str, Any]],
    steps_by_id: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], tuple[str, str] | None]:
    params = dict(step["params"])
    dep_id = step["depends_on"]
    if dep_id is None:
        return params, None

    dep_res = results_by_id.get(dep_id)
    dep_step = steps_by_id.get(dep_id)
    if dep_res is None or dep_step is None or dep_res.get("status") != "ok":
        return params, ("dependency_unavailable", f"Bước phụ thuộc {dep_id!r} không ở trạng thái ok")

    items = dep_res.get("items") or []
    if not items:
        return params, ("empty_reference", f"Bước phụ thuộc {dep_id!r} không trả về mục nào")

    raw_ref = step["ref_field"] or _default_ref_for_tool(dep_step["tool"])
    target_param: str | None = None
    field_path = raw_ref
    if "->" in raw_ref:
        field_path, target_param = raw_ref.split("->", 1)
        field_path = field_path.strip()
        target_param = target_param.strip()

    resolved_val: Any = None
    if field_path == "neighbor_ids":
        resolved_val = _extract_neighbor_ids(dep_res, dep_step)
    elif field_path.startswith("items"):
        resolved_val = _walk_path({"items": items}, _parse_path_tokens(field_path))
    else:
        tokens = _parse_path_tokens(field_path)
        resolved_val = _walk_path(items[0], tokens)
        if resolved_val is None and field_path == "id" and isinstance(items[0], dict):
            node_obj = items[0].get("node")
            if isinstance(node_obj, dict):
                resolved_val = node_obj.get("id")

    if resolved_val is None or resolved_val == [] or resolved_val == "":
        return params, ("unresolved_reference", f"Không trích được {field_path!r} từ bước {dep_id!r}")

    replaced = False
    for k, v in list(params.items()):
        if v == "$ref":
            params[k] = resolved_val
            replaced = True
    if not replaced:
        if target_param is None:
            if step["tool"] == "trace_flow" and isinstance(resolved_val, int) and not isinstance(resolved_val, bool):
                target_param = "flow_id"
            else:
                target_param = _DEFAULT_TARGET_PARAM.get(step["tool"], "node_id")
        if target_param not in params or params[target_param] is None:
            params[target_param] = resolved_val

    return params, None


def _ensure_node_allowed(model: ModelGraph | None, node_id: str) -> None:
    if model is not None and not model.allows_node(node_id):
        raise protected_source()


def _exec_search(
    store: GraphStore,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    data_dir: Path | None,
    pid: str | None,
    step_limit: int | None,
) -> list[dict[str, Any]]:
    query = params.get("query")
    if not isinstance(query, str) or not query.strip():
        raise ApiError(400, "bad_param", "search yêu cầu query không rỗng")
    kinds = params.get("kinds")
    if kinds is not None and (not isinstance(kinds, list) or not all(isinstance(k, str) for k in kinds)):
        raise ApiError(400, "bad_param", "kinds phải là danh sách chuỗi")
    raw_lim = step_limit if step_limit is not None else params.get("limit", 20)
    if not _is_positive_int(raw_lim):
        raise ApiError(400, "bad_param", "limit phải là số nguyên >= 1")
    limit = max(1, min(int(raw_lim), 100))
    mode = str(params.get("mode", "keyword"))
    explain = bool(params.get("explain", False))
    any_terms = bool(params.get("any_terms", False))
    return search_json(
        store,
        query,
        kinds,
        limit,
        source=policy,
        mode=mode,
        data_dir=data_dir,
        project_id=pid,
        any_terms=any_terms,
        explain=explain,
    )


def _exec_get_node(
    store: GraphStore,
    root: Path,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
) -> dict[str, Any]:
    explicit_id = params.get("node_id") or params.get("id")
    label = params.get("label")
    raw = label or explicit_id
    anchor = params.get("anchor")
    sections = params.get("sections")
    if not raw and not anchor:
        raise ApiError(400, "bad_param", "get_node yêu cầu node_id, label hoặc anchor")
    if isinstance(raw, str):
        _ensure_node_allowed(model, raw)
    if sections is None and anchor is None:
        assert isinstance(raw, str)
        return get_node_json(store, raw, source=policy)
    req_sections = (
        [p.strip() for p in sections.split(",") if p.strip()]
        if isinstance(sections, str)
        else [str(p).strip() for p in (sections or []) if str(p).strip()]
    ) or ["profile"]
    resolved_id = str(raw) if raw else None
    profile_payload: dict[str, Any] | None = None
    if "profile" in req_sections or anchor is not None:
        profile_payload = resolve_symbol_profile(
            store,
            root,
            node_id=str(explicit_id) if explicit_id else None,
            label=str(label) if label and not explicit_id else None,
            anchor=str(anchor) if anchor else None,
            source=policy,
        )
        if profile_payload.get("ambiguous"):
            return {**profile_payload, "sections": req_sections}
        if isinstance(profile_payload.get("node"), dict) and profile_payload["node"].get("id"):
            resolved_id = str(profile_payload["node"]["id"])
    if not resolved_id:
        raise ApiError(400, "bad_param", "Không phân giải được nút cho get_node")
    _ensure_node_allowed(model, resolved_id)
    out = get_node_json(store, resolved_id, source=policy)
    out["sections"] = req_sections
    if profile_payload is not None:
        out["profile"] = profile_payload
    return out


def _parse_neighbor_relation_filter(
    types: Any,
    relation_filter: str,
) -> set[EdgeType] | None:
    wanted: set[EdgeType] | None = parse_edge_types(types) if types else None
    if not relation_filter:
        return wanted
    try:
        rel_types = set(parse_relation_filter(relation_filter))
    except ValueError as exc:
        raise ApiError(400, "bad_param", str(exc)) from exc
    return (wanted & rel_types) if wanted is not None else rel_types


def _merge_multi_node_neighbors(
    store: GraphStore,
    node_ids: list[str],
    wanted: set[EdgeType] | None,
    direction: str,
    depth: int,
    limit: int,
    policy: SourcePolicy | None,
) -> dict[str, Any]:
    merged_nodes: dict[str, dict[str, Any]] = {}
    merged_edges: dict[tuple[Any, Any, Any], dict[str, Any]] = {}
    any_truncated = False
    for nid in node_ids:
        if wanted is not None and not wanted:
            found = store.get_node(nid)
            if found is not None:
                nd = node_json(found)
                merged_nodes.setdefault(nd["id"], nd)
            continue
        hood = neighbors_json(store, nid, wanted, direction, depth, limit, source=policy)
        any_truncated = any_truncated or bool(hood.get("truncated"))
        for nd in hood.get("nodes") or []:
            if isinstance(nd, dict) and nd.get("id"):
                merged_nodes.setdefault(str(nd["id"]), nd)
        for ed in hood.get("edges") or []:
            if isinstance(ed, dict):
                ek = (ed.get("source"), ed.get("target"), ed.get("type"))
                merged_edges.setdefault(ek, ed)
    nodes_list = list(merged_nodes.values())[:limit]
    kept_ids = {n["id"] for n in nodes_list}
    edges_list = [
        e for e in merged_edges.values()
        if e.get("source") in kept_ids and e.get("target") in kept_ids
    ]
    return {
        "nodes": nodes_list,
        "edges": edges_list,
        "truncated": any_truncated or len(merged_nodes) > limit,
        "total": len(nodes_list),
    }


def _exec_get_neighbors(
    store: GraphStore,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    step_limit: int | None,
) -> dict[str, Any]:
    raw_node = params.get("node_id") or params.get("id") or params.get("label")
    if isinstance(raw_node, list):
        node_ids = [str(n) for n in raw_node if isinstance(n, str) and n.strip()][:MAX_REF_FANOUT]
    elif isinstance(raw_node, str) and raw_node.strip():
        node_ids = [raw_node.strip()]
    else:
        raise ApiError(400, "bad_param", "get_neighbors yêu cầu node_id hoặc label")
    if not node_ids:
        raise ApiError(400, "bad_param", "Danh sách node_id rỗng")

    direction = str(params.get("direction", "both"))
    if direction not in ("in", "out", "both"):
        raise ApiError(400, "bad_param", f"direction không hợp lệ: {direction!r}")
    raw_depth = params.get("depth", 1)
    if not _is_positive_int(raw_depth):
        raise ApiError(400, "bad_param", "depth phải là số nguyên >= 1")
    depth = max(1, min(int(raw_depth), 3))
    raw_lim = step_limit if step_limit is not None else params.get("limit", 200)
    if not _is_positive_int(raw_lim):
        raise ApiError(400, "bad_param", "limit phải là số nguyên >= 1")
    limit = max(1, min(int(raw_lim), 2000))

    raw_rel = params.get("relation_filter")
    if raw_rel is not None and not isinstance(raw_rel, str):
        raise ApiError(400, "bad_param", "relation_filter phải là chuỗi")
    wanted = _parse_neighbor_relation_filter(
        params.get("types"), (raw_rel or "").strip(),
    )
    for nid in node_ids:
        _ensure_node_allowed(model, nid)

    if len(node_ids) == 1:
        nid = node_ids[0]
        if wanted is not None and not wanted:
            found = store.get_node(nid)
            if found is None:
                raise ApiError(404, "unknown_node", f"Không có nút {nid}")
            return {"nodes": [node_json(found)], "edges": [], "truncated": False, "total": 1}
        return neighbors_json(store, nid, wanted, direction, depth, limit, source=policy)

    return _merge_multi_node_neighbors(
        store, node_ids, wanted, direction, depth, limit, policy,
    )


def _exec_get_impact(
    store: GraphStore,
    root: Path,
    graph_db: Path | None,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    step_limit: int | None,
) -> dict[str, Any]:
    node_id = params.get("node_id") or params.get("node")
    include_http = bool(params.get("include_http", True))
    incompat = bool(params.get("incompatible_calls", False))
    anchor = params.get("anchor")
    diff_scope = params.get("diff_scope")
    if isinstance(node_id, str) and node_id:
        _ensure_node_allowed(model, node_id)

    if anchor is not None or diff_scope is not None:
        res = impact_for_anchor(
            store,
            anchor=anchor,
            diff_scope=diff_scope,
            node_id=str(node_id) if node_id else None,
            include_http=include_http,
            incompatible_calls=incompat,
            root=root,
            db_path=graph_db,
            source=policy,
        )
    elif not node_id:
        res = changes_json(store, root, include_http=include_http, source=policy)
        if incompat:
            changed_pks = [
                store.pk_of(n["id"])
                for n in res.get("changed_nodes") or []
                if store.get_node(n["id"]) is not None
            ]
            res["incompatible_calls"] = incompatible_calls_for_pks(
                store, changed_pks, root=root, source=policy, expand_containers=False,
            )
    else:
        try:
            res = impact_of(
                store,
                str(node_id),
                include_http=include_http,
                incompatible_calls=incompat,
                root=root,
                source=policy,
            )
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {node_id}") from exc

    if step_limit is not None and isinstance(res.get("impacted"), list) and len(res["impacted"]) > step_limit:
        res = {**res, "impacted": res["impacted"][:step_limit], "truncated": True}
    return res


def _exec_trace_flow(
    store: GraphStore,
    root: Path,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    step_limit: int | None,
) -> dict[str, Any]:
    flow_id = params.get("flow_id")
    entry = params.get("entry")
    view = str(params.get("view", "bfs"))
    if entry is not None:
        if not isinstance(entry, str) or not entry.strip():
            raise ApiError(400, "bad_param", "entry phải là chuỗi không rỗng")
        _ensure_node_allowed(model, entry)
    if flow_id is not None and (isinstance(flow_id, bool) or not isinstance(flow_id, int) or flow_id < 1):
        raise ApiError(400, "bad_param", "flow_id phải là số nguyên >= 1")
    raw_depth = params.get("depth")
    depth: int | None = None
    if raw_depth is not None:
        if not _is_positive_int(raw_depth) or raw_depth > 20:
            raise ApiError(400, "bad_param", "depth phải thuộc [1, 20]")
        depth = int(raw_depth)
    res = trace_flow_data(
        store,
        flow_id=flow_id,
        entry=entry,
        include_http=bool(params.get("include_http", True)),
        root=root,
        view=view,  # type: ignore[arg-type]
        include_boundaries=bool(params.get("include_boundaries", False)),
        depth=depth,
        source=policy,
        include_guards=bool(params.get("include_guards", False)),
        include_effects=bool(params.get("include_effects", False)),
    )
    if step_limit is not None and isinstance(res.get("steps"), list) and len(res["steps"]) > step_limit:
        res = {**res, "steps": res["steps"][:step_limit], "truncated": True}
    return res


def _exec_list_routes(
    store: GraphStore,
    root: Path,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    step_limit: int | None,
) -> dict[str, Any]:
    raw_lim = step_limit if step_limit is not None else params.get("limit", 100)
    if not _is_positive_int(raw_lim):
        raise ApiError(400, "bad_param", "limit phải là số nguyên >= 1")
    limit = max(1, min(int(raw_lim), 2000))
    return list_routes_catalog(
        store,
        root,
        keep_file=policy.allows if policy is not None else None,
        method=params.get("method"),
        module=params.get("module"),
        q=params.get("query") or params.get("q"),
        limit=limit,
        drift=bool(params.get("drift", False)),
    )


def _exec_list_screens(
    store: GraphStore,
    root: Path,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    step_limit: int | None,
) -> dict[str, Any]:
    lang = str(params.get("lang", "vi"))
    if lang not in ("vi", "en"):
        raise ApiError(400, "bad_param", f"lang không hợp lệ: {lang!r}")
    res = list_screens_view(
        store,
        root,
        keep_file=policy.allows if policy is not None else None,
        lang=lang,
        sections=params.get("sections"),
        include_events=bool(params.get("include_events", False)),
    )
    if step_limit is not None and isinstance(res.get("screens"), list) and len(res["screens"]) > step_limit:
        res = {**res, "screens": res["screens"][:step_limit], "truncated": True}
    return res


def _exec_get_architecture(
    store: GraphStore,
    root: Path,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    step_limit: int | None,
) -> dict[str, Any]:
    view = str(params.get("view", "blocks"))
    parent = params.get("parent")
    focus = params.get("focus")
    lang = str(params.get("lang", "vi"))
    if view not in ("features", "story", "deployment") and view not in ARCH_VIEWS:
        raise ApiError(400, "bad_param", f"Góc nhìn kiến trúc không hợp lệ: {view!r}")
    if model is not None and focus is not None and (
        not model.allows_node(str(focus)) or not model._allows_ref(_focus_to_canonical(str(focus)))
    ):
        raise protected_source()
    if model is not None and isinstance(parent, str) and parent and not model._allows_ref(parent):
        raise protected_source()

    keep = policy.allows if policy is not None else None
    try:
        if view == "atlas":
            detail = int(params.get("detail", step_limit or 400))
            return build_atlas(
                store.conn,
                parent=parent or None,
                detail=max(1, min(detail, 2000)),
                source=policy,
                keep_file=keep,
                mode=params.get("mode"),
                webgl_available=bool(params.get("webgl_available", True)),
                reduced_motion=bool(params.get("reduced_motion", False)),
                locale="en" if lang == "en" else "vi",
            )
        if view == "deployment":
            return build_deployment_view(store, root, keep_file=keep, lang="en" if lang == "en" else "vi")
        if view == "c4":
            return build_c4(
                store,
                root,
                keep_file=keep,
                lang="en" if lang == "en" else "vi",
                projection=params.get("projection"),
                level=params.get("level", "container"),
            )
        if view == "story":
            return build_architecture_story(
                store,
                project_id=store.project_id(),
                parent_block=parent or None,
                focus_node_ids=[str(focus)] if focus else None,
                lang="en" if lang == "en" else "vi",
                source=policy,
                root=root,
            )
        if view == "features":
            ov = build_overview(store, root, keep_file=keep)
            groups = list(ov.get("feature_groups") or [])
            if parent:
                groups = [g for g in groups if g.get("id") == parent or g.get("package") == parent]
            return {"view": "features", "parent": parent, "feature_groups": groups}
        if view == "blocks" and focus is None and policy is None:
            return architecture_json(store.conn, parent)
        return build_architecture_projection(
            store.conn,
            view=view,
            parent=parent or None,
            focus=focus,
            root=root,
            keep_file=keep,
        )
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc


def _exec_recall(
    store: GraphStore,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    data_dir: Path | None,
    pid: str | None,
    step_limit: int | None,
    audience: AudienceMode,
) -> dict[str, Any]:
    node_id = params.get("node_id")
    if isinstance(node_id, str) and node_id:
        _ensure_node_allowed(model, node_id)
    raw_lim = step_limit if step_limit is not None else params.get("limit", 20)
    if not _is_positive_int(raw_lim):
        raise ApiError(400, "bad_param", "limit phải là số nguyên >= 1")
    limit = max(1, min(int(raw_lim), 200))
    allows = memory.source_filter(policy, store.conn) if policy is not None else None
    return memory.recall(
        store.conn,
        query=params.get("query") or params.get("q"),
        node_id=node_id,
        limit=limit,
        allows=allows,
        include_history=bool(params.get("include_history", False)),
        scope=params.get("scope"),
        data_dir=data_dir,
        project_id=pid,
        source=policy,
        include_private=(audience != "model"),
        as_of=params.get("as_of"),
        known_at=params.get("known_at"),
    )


def _execute_single_tool(
    store: GraphStore,
    root: Path,
    graph_db: Path | None,
    tool: str,
    params: dict[str, Any],
    *,
    policy: SourcePolicy | None,
    model: ModelGraph | None,
    data_dir: Path | None,
    pid: str | None,
    step_limit: int | None,
    audience: AudienceMode,
) -> Any:
    if tool == "search":
        return _exec_search(store, params, policy=policy, data_dir=data_dir, pid=pid, step_limit=step_limit)
    if tool == "get_node":
        return _exec_get_node(store, root, params, policy=policy, model=model)
    if tool == "get_neighbors":
        return _exec_get_neighbors(store, params, policy=policy, model=model, step_limit=step_limit)
    if tool == "get_impact":
        return _exec_get_impact(store, root, graph_db, params, policy=policy, model=model, step_limit=step_limit)
    if tool == "trace_flow":
        return _exec_trace_flow(store, root, params, policy=policy, model=model, step_limit=step_limit)
    if tool == "list_routes":
        return _exec_list_routes(store, root, params, policy=policy, step_limit=step_limit)
    if tool == "list_screens":
        return _exec_list_screens(store, root, params, policy=policy, step_limit=step_limit)
    if tool == "get_architecture":
        return _exec_get_architecture(store, root, params, policy=policy, model=model, step_limit=step_limit)
    if tool == "recall":
        return _exec_recall(
            store, params, policy=policy, model=model, data_dir=data_dir, pid=pid,
            step_limit=step_limit, audience=audience,
        )
    raise ApiError(400, "forbidden_tool", f"Tool {tool!r} không được hỗ trợ")


def _to_step_items(tool: str, raw: Any) -> list[Any]:
    if tool == "search" and isinstance(raw, list):
        return raw
    if isinstance(raw, list):
        return raw
    if isinstance(raw, dict):
        return [raw]
    return [] if raw is None else [raw]


def _make_step_shell(
    step_id: str,
    tool: str,
    *,
    status: str,
    items: list[Any],
    truncated: bool = False,
    error: dict[str, str] | None = None,
) -> dict[str, Any]:
    item_count = len(items)
    if len(items) == 1 and isinstance(items[0], dict):
        for list_key in _TRIM_LIST_KEYS.get(tool, ()):
            val = items[0].get(list_key)
            if isinstance(val, list):
                item_count = len(val)
                break
    out: dict[str, Any] = {
        "id": step_id,
        "tool": tool,
        "status": status,
        "item_count": item_count,
        "bytes": 0,
        "truncated": truncated,
        "items": items,
        "error": error,
    }
    out["bytes"] = _json_bytes(out)
    return out


def _trim_dict_payload(tool: str, payload: dict[str, Any], remaining_bytes: int, step_id: str) -> dict[str, Any]:
    trimmed = dict(payload)
    for key in _TRIM_LIST_KEYS.get(tool, ()):
        val = trimmed.get(key)
        if not isinstance(val, list) or not val:
            continue
        kept: list[Any] = []
        for entry in val:
            cand = {**trimmed, key: [*kept, entry], "truncated": True}
            cand_shell = _make_step_shell(
                step_id,
                tool,
                status="truncated",
                items=[cand],
                truncated=True,
                error={"code": "budget_exceeded", "message": "Cắt kết quả theo ngân sách byte/token"},
            )
            if cand_shell["bytes"] <= remaining_bytes:
                kept.append(entry)
            else:
                break
        trimmed[key] = kept
        trimmed["truncated"] = True
    return trimmed


def _fit_step_to_budget(
    step_id: str,
    tool: str,
    items: list[Any],
    remaining_bytes: int,
) -> tuple[dict[str, Any], bool]:
    shell = _make_step_shell(step_id, tool, status="ok", items=items)
    if shell["bytes"] <= remaining_bytes:
        return shell, False

    budget_err = {"code": "budget_exceeded", "message": "Vượt ngân sách byte/token cho phép"}
    if tool == "search":
        kept: list[Any] = []
        for entry in items:
            cand = _make_step_shell(step_id, tool, status="truncated", items=[*kept, entry], truncated=True, error=budget_err)
            if cand["bytes"] <= remaining_bytes:
                kept.append(entry)
            else:
                break
        res = _make_step_shell(step_id, tool, status="truncated", items=kept, truncated=True, error=budget_err)
        if res["bytes"] > remaining_bytes:
            res = _make_step_shell(step_id, tool, status="truncated", items=[], truncated=True, error=budget_err)
        return res, True

    if len(items) == 1 and isinstance(items[0], dict):
        trimmed_dict = _trim_dict_payload(tool, items[0], remaining_bytes, step_id)
        cand = _make_step_shell(step_id, tool, status="truncated", items=[trimmed_dict], truncated=True, error=budget_err)
        if cand["bytes"] <= remaining_bytes:
            return cand, True

    return _make_step_shell(step_id, tool, status="truncated", items=[], truncated=True, error=budget_err), True


def _is_cancelled(cancel: threading.Event | Callable[[], bool] | None) -> bool:
    if cancel is None:
        return False
    if isinstance(cancel, threading.Event):
        return cancel.is_set()
    return bool(cancel())


def _compact_step_value(val: Any) -> Any:
    if isinstance(val, dict):
        return {
            k: _compact_step_value(v)
            for k, v in val.items()
            if v is not None and v != [] and v != {} and k not in ("doc", "signature")
        }
    if isinstance(val, list):
        return [_compact_step_value(x) for x in val]
    return val


def execute_batch_query_with_store(
    store: GraphStore,
    root: Path,
    request: dict[str, Any],
    *,
    graph_db: Path | None = None,
    data_dir: Path | None = None,
    audience: AudienceMode = "model",
    allowed_tools: Collection[str] | None = None,
    mode_checker: Callable[[int, str], tuple[bool, str | None]] | None = None,
    cancel: threading.Event | Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Thực thi kế hoạch `batch_query` trên `GraphStore` chỉ đọc đã mở, tái sử dụng `SourcePolicy`/`ModelGraph`."""
    started = time.perf_counter()
    steps, token_budget, byte_budget, _ = validate_batch_request(request)
    effective_byte_cap = min(byte_budget, token_budget * 4)
    compact = bool(request.get("compact", False))

    policy = SourcePolicy(root, store.last_exclude()) if audience == "model" else None
    model = ModelGraph(store, root, source=policy) if policy is not None else None
    pid = store.project_id()

    steps_by_id = {st["id"]: st for st in steps}
    results_by_id: dict[str, dict[str, Any]] = {}
    step_results: list[dict[str, Any]] = []

    total_bytes = 0
    truncated = False
    cancelled = False
    stopped_at_step_id: str | None = None
    stopped_reason: str | None = None
    steps_executed = 0

    for idx, step in enumerate(steps):
        sid = step["id"]
        tool = step["tool"]

        if _is_cancelled(cancel):
            cancelled = True
            stopped_at_step_id = sid
            stopped_reason = "cancelled"
            res = _make_step_shell(
                sid,
                tool,
                status="cancelled",
                items=[],
                error={"code": "cancelled", "message": "Batch query đã bị huỷ trước bước này"},
            )
            step_results.append(res)
            results_by_id[sid] = res
            break

        if allowed_tools is not None and tool not in allowed_tools:
            res = _make_step_shell(
                sid,
                tool,
                status="denied",
                items=[],
                error={"code": "tool_denied", "message": f"Tool {tool!r} không được phép trong chế độ hiện tại"},
            )
            step_results.append(res)
            results_by_id[sid] = res
            continue

        if mode_checker is not None:
            allowed_now, deny_reason = mode_checker(idx, tool)
            if not allowed_now:
                res = _make_step_shell(
                    sid,
                    tool,
                    status="denied",
                    items=[],
                    error={"code": "tool_denied", "message": deny_reason or f"Tool {tool!r} bị chặn sau khi đổi chế độ"},
                )
                step_results.append(res)
                results_by_id[sid] = res
                continue

        remaining_bytes = effective_byte_cap - total_bytes
        if remaining_bytes <= 0:
            truncated = True
            stopped_at_step_id = sid
            stopped_reason = "budget_exceeded"
            res = _make_step_shell(
                sid,
                tool,
                status="truncated",
                items=[],
                truncated=True,
                error={"code": "budget_exceeded", "message": "Đã hết ngân sách byte/token trước khi chạy bước"},
            )
            step_results.append(res)
            results_by_id[sid] = res
            break

        try:
            resolved_params, ref_err = _resolve_step_reference(step, results_by_id, steps_by_id)
        except ValueError as exc:
            resolved_params, ref_err = {}, ("bad_param", str(exc))
        if ref_err is not None:
            res = _make_step_shell(
                sid,
                tool,
                status="error",
                items=[],
                error={"code": ref_err[0], "message": ref_err[1]},
            )
            step_results.append(res)
            results_by_id[sid] = res
            total_bytes += res["bytes"]
            continue

        try:
            raw = _execute_single_tool(
                store,
                root,
                graph_db,
                tool,
                resolved_params,
                policy=policy,
                model=model,
                data_dir=data_dir,
                pid=pid,
                step_limit=step["limit"],
                audience=audience,
            )
            if model is not None and tool not in ("list_routes", "list_screens"):
                raw = model.filter(raw)
            steps_executed += 1
        except ApiError as exc:
            is_denied = exc.status == 403 or exc.code == "protected_source"
            res = _make_step_shell(
                sid,
                tool,
                status="denied" if is_denied else "error",
                items=[],
                error={"code": exc.code, "message": exc.message},
            )
            step_results.append(res)
            results_by_id[sid] = res
            total_bytes += res["bytes"]
            continue
        except ValueError as exc:
            res = _make_step_shell(
                sid,
                tool,
                status="error",
                items=[],
                error={"code": "bad_param", "message": str(exc)},
            )
            step_results.append(res)
            results_by_id[sid] = res
            total_bytes += res["bytes"]
            continue

        items = _to_step_items(tool, raw)
        if compact:
            items = _compact_step_value(items)
        step_res, was_cut = _fit_step_to_budget(sid, tool, items, remaining_bytes)
        step_results.append(step_res)
        results_by_id[sid] = step_res
        total_bytes += step_res["bytes"]
        if was_cut:
            truncated = True
            stopped_at_step_id = sid
            stopped_reason = "budget_exceeded"
            break

    return {
        "steps": step_results,
        "total_bytes": total_bytes,
        "estimated_tokens": _estimate_tokens(total_bytes),
        "truncated": truncated,
        "cancelled": cancelled,
        "stopped_at_step_id": stopped_at_step_id,
        "stopped_reason": stopped_reason,
        "total_latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
        "steps_executed": steps_executed,
    }


def execute_batch_query(
    root: Path,
    graph_db: Path,
    request: dict[str, Any],
    *,
    data_dir: Path | None = None,
    audience: AudienceMode = "model",
    allowed_tools: Collection[str] | None = None,
    mode_checker: Callable[[int, str], tuple[bool, str | None]] | None = None,
    cancel: threading.Event | Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Mở `graph.db` ở chế độ chỉ đọc một lần cho cả chuỗi bước `batch_query`."""
    validate_batch_request(request)
    try:
        conn = open_graph_db(graph_db, read_only=True)
    except (sqlite3.Error, OSError) as exc:
        raise ApiError(404, "graph_unavailable", f"Không mở được dữ liệu đồ thị: {exc}") from exc
    try:
        conn.execute("PRAGMA query_only = ON")
        with closing(conn):
            store = GraphStore(conn)
            if not store.has_published_graph():
                raise ApiError(409, "not_indexed", "Dự án chưa được lập chỉ mục xong")
            return execute_batch_query_with_store(
                store,
                root,
                request,
                graph_db=graph_db,
                data_dir=data_dir,
                audience=audience,
                allowed_tools=allowed_tools,
                mode_checker=mode_checker,
                cancel=cancel,
            )
    except sqlite3.Error as exc:
        raise ApiError(500, "graph_error", f"Lỗi đọc CSDL đồ thị: {exc}") from exc
