"""Đối chiếu HTTP runtime quan sát được (HAR / Playwright trace) với route tĩnh (`G043` / `E11`).

- Phân loại đủ 3 trạng thái: `matched`, `static_unobserved`, `observed_only`.
- Áp dụng `SourcePolicy` (`keep_file`) trên route tĩnh để không rò thông tin tệp bị chặn.
- Không đọc dữ liệu bí mật (query, header, cookie, body thô); chỉ đọc bảng `vet_chay_http_quan_sat`
  và tuỳ chọn `observed_shapes` thuần `{field_path: type_name}` trong bộ nhớ.
"""
from __future__ import annotations

import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.storage.store.graph_store import GraphStore

_VALID_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"})
_PARAM_SEG_RE = re.compile(r"^(?::[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\})$")
_ARRAY_TYPE_RE = re.compile(r"(?:\[\]$|^(?:list|array|set|tuple)\b)", re.IGNORECASE)
_OBJECT_TYPE_RE = re.compile(r"^(?:dict|record|map|object)\b", re.IGNORECASE)


def _is_param_seg(seg: str) -> bool:
    return bool(_PARAM_SEG_RE.match(seg))


def _normalize_static_pattern(path: str) -> str:
    segs = [":id" if _is_param_seg(s) else s for s in path.strip("/").split("/") if s]
    return "/" + "/".join(segs) if segs else "/"


def _normalize_report_method(raw: str) -> str:
    upper = (raw or "ALL").strip().upper()
    if upper == "ANY":
        return "ALL"
    return upper if upper in _VALID_METHODS else "ALL"


def _normalize_declared_type(raw_type: str | None) -> str | None:
    if not raw_type:
        return None
    cleaned = raw_type.strip()
    low = cleaned.lower()
    if low in ("number", "int", "float", "double", "decimal", "integer"):
        return "number"
    if low in ("string", "str", "uuid", "date", "datetime"):
        return "string"
    if low in ("boolean", "bool"):
        return "boolean"
    if _ARRAY_TYPE_RE.search(cleaned):
        return "array"
    if _OBJECT_TYPE_RE.match(cleaned):
        return "object"
    if low == "null":
        return "null"
    return low


def _path_match_score(static_path: str, observed_path: str) -> int | None:
    if static_path == observed_path:
        return 1000
    s_segs = [s for s in static_path.strip("/").split("/") if s]
    o_segs = [s for s in observed_path.strip("/").split("/") if s]
    if len(s_segs) != len(o_segs):
        return None
    exact_literals = 0
    for ss, os_seg in zip(s_segs, o_segs, strict=True):
        if ss == os_seg:
            exact_literals += 1
        elif _is_param_seg(ss):
            continue
        else:
            return None
    return exact_literals


def _match_static_route(
    obs_method: str,
    obs_path: str,
    static_routes: list[dict[str, Any]],
) -> dict[str, Any] | None:
    best: tuple[tuple[int, int], dict[str, Any]] | None = None
    for route in static_routes:
        r_method = _normalize_report_method(str(route.get("method") or "ALL"))
        r_path = str(route.get("path") or "/")
        exact_method = r_method == obs_method
        wildcard = r_method == "ALL" or obs_method == "ALL"
        if not exact_method and not wildcard:
            continue
        score = _path_match_score(r_path, obs_path)
        if score is None:
            continue
        rank = (1 if exact_method else 0, score)
        if best is None or rank > best[0]:
            best = (rank, route)
    return best[1] if best is not None else None


def _lookup_shape_bucket(
    observed_shapes: dict[str, Any] | None,
    obs_method: str,
    obs_path: str,
    static_route: dict[str, Any],
) -> dict[str, dict[str, list[str] | set[str]]]:
    if not observed_shapes:
        return {}
    keys = (
        f"{obs_method} {obs_path}",
        f"{_normalize_report_method(str(static_route.get('method') or 'ALL'))} {_normalize_static_pattern(str(static_route.get('path') or '/'))}",
        f"{static_route.get('method')} {static_route.get('path')}",
    )
    for k in keys:
        val = observed_shapes.get(k)
        if isinstance(val, dict):
            return val
    return {}


def _diff_single_shape(
    declared_list: list[Any],
    obs_shape: dict[str, Any],
) -> list[dict[str, Any]]:
    mismatches: list[dict[str, Any]] = []
    declared_map: dict[str, str | None] = {}
    for item in declared_list:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            declared_map[item["name"]] = _normalize_declared_type(item.get("type"))

    if declared_map:
        for fname in sorted(declared_map):
            dec_type = declared_map[fname]
            obs_types_raw = obs_shape.get(fname)
            if obs_types_raw is None:
                mismatches.append(
                    {
                        "field_path": fname,
                        "declared_type": dec_type,
                        "observed_type": None,
                        "kind": "missing_in_observed",
                    }
                )
                continue
            obs_types = sorted({str(t) for t in obs_types_raw if str(t) != "null"})
            if dec_type is None:
                continue
            for obs_t in obs_types:
                if obs_t != dec_type:
                    mismatches.append(
                        {
                            "field_path": fname,
                            "declared_type": dec_type,
                            "observed_type": obs_t,
                            "kind": "type_mismatch",
                        }
                    )
        for fname in sorted(obs_shape):
            if fname not in declared_map:
                obs_types = sorted(str(t) for t in obs_shape[fname])
                mismatches.append(
                    {
                        "field_path": fname,
                        "declared_type": None,
                        "observed_type": obs_types[0] if obs_types else None,
                        "kind": "extra_in_observed",
                    }
                )
    else:
        # Không có DTO khai báo tĩnh nhưng các lần gọi runtime tự mâu thuẫn kiểu trên cùng trường
        for fname in sorted(obs_shape):
            obs_types = sorted({str(t) for t in obs_shape[fname] if str(t) != "null"})
            if len(obs_types) > 1:
                mismatches.append(
                    {
                        "field_path": fname,
                        "declared_type": obs_types[0],
                        "observed_type": obs_types[-1],
                        "kind": "type_mismatch",
                    }
                )
    return mismatches


def _compare_shapes(
    static_route: dict[str, Any],
    obs_method: str,
    obs_path: str,
    observed_shapes: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    bucket = _lookup_shape_bucket(observed_shapes, obs_method, obs_path, static_route)
    if not bucket:
        return []
    resp_shape_raw = bucket.get("response") or {}
    req_shape_raw = bucket.get("request") or {}
    contract = static_route.get("contract") or {}

    mismatches: list[dict[str, Any]] = []
    if resp_shape_raw:
        mismatches.extend(_diff_single_shape(contract.get("output_dto_fields") or [], resp_shape_raw))
    if req_shape_raw:
        mismatches.extend(_diff_single_shape(contract.get("input_dto_fields") or [], req_shape_raw))

    return mismatches


def _select_http_run(
    store: GraphStore,
    run_id: str | None,
    *,
    allow_missing_explicit: bool = False,
) -> tuple[int | None, str, str]:
    if run_id is not None:
        clean_run_id = run_id.strip()
        if not clean_run_id:
            raise ApiError(400, "bad_param", "run_id không được để trống")
        row = store.conn.execute(
            "SELECT ma_lan_chay, run_id, dinh_dang FROM vet_chay_lan"
            " WHERE run_id = ? AND dinh_dang IN ('har', 'playwright_trace')",
            (clean_run_id,),
        ).fetchone()
        if row is None:
            if allow_missing_explicit:
                return None, clean_run_id, "har"
            raise ApiError(404, "not_found", f"Không tìm thấy lần chạy HTTP runtime '{clean_run_id}'")
        return int(row[0]), str(row[1]), str(row[2])

    row = store.conn.execute(
        "SELECT ma_lan_chay, run_id, dinh_dang FROM vet_chay_lan"
        " WHERE dinh_dang IN ('har', 'playwright_trace')"
        " ORDER BY nap_luc DESC, ma_lan_chay DESC LIMIT 1"
    ).fetchone()
    if row is None:
        return None, "", "har"
    return int(row[0]), str(row[1]), str(row[2])


def build_observed_diff_from_catalog(
    store: GraphStore,
    root: Path,
    *,
    catalog: dict[str, Any],
    run_id: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    observed_shapes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Đối chiếu danh mục route tĩnh đã lọc với bảng `vet_chay_http_quan_sat` của một `run_id`."""
    store.conn.execute("PRAGMA trusted_schema = OFF")
    ma_lan_chay, resolved_run_id, resolved_format = _select_http_run(
        store,
        run_id,
        allow_missing_explicit=observed_shapes is not None,
    )

    static_routes: list[dict[str, Any]] = list(catalog.get("routes") or [])
    allowed_by_id: dict[str, dict[str, Any]] = {
        str(r["id"]): r for r in static_routes if r.get("id") is not None
    }

    items: list[dict[str, Any]] = []
    matched_static_ids: set[str] = set()

    if ma_lan_chay is not None:
        obs_rows = store.conn.execute(
            "SELECT h.method, h.path_pattern, h.status_code, h.so_luong,"
            "       n.id_nut AS route_id, t.duong_dan_tuong_doi AS route_file"
            " FROM vet_chay_http_quan_sat h"
            " LEFT JOIN nut n ON n.ma_nut = h.ma_nut_route"
            " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE h.ma_lan_chay = ?"
            " ORDER BY h.method, h.path_pattern, ifnull(h.status_code, -1)",
            (ma_lan_chay,),
        ).fetchall()

        for row in obs_rows:
            obs_method = _normalize_report_method(str(row[0]))
            obs_path = str(row[1])
            obs_status = int(row[2]) if row[2] is not None else None
            obs_count = int(row[3])
            stored_route_id = str(row[4]) if row[4] is not None else None
            stored_route_file = str(row[5]) if row[5] is not None else None

            is_blocked_static = stored_route_file == EXTERNAL_FILE or (
                keep_file is not None and stored_route_file is not None and not keep_file(stored_route_file)
            )
            matched_route: dict[str, Any] | None = None
            if not is_blocked_static:
                if stored_route_id and stored_route_id in allowed_by_id:
                    matched_route = allowed_by_id[stored_route_id]
                else:
                    matched_route = _match_static_route(obs_method, obs_path, static_routes)

            if matched_route is not None:
                rid = str(matched_route["id"])
                matched_static_ids.add(rid)
                mismatches = _compare_shapes(matched_route, obs_method, obs_path, observed_shapes)
                items.append(
                    {
                        "run_id": resolved_run_id,
                        "method": obs_method,
                        "path_pattern": obs_path,
                        "status_code": obs_status,
                        "observed_count": obs_count,
                        "status": "matched",
                        "route_node_id": rid,
                        "mismatches": mismatches,
                    }
                )
            else:
                items.append(
                    {
                        "run_id": resolved_run_id,
                        "method": obs_method,
                        "path_pattern": obs_path,
                        "status_code": obs_status,
                        "observed_count": obs_count,
                        "status": "observed_only",
                        "route_node_id": None,
                        "mismatches": [],
                    }
                )

    for route in static_routes:
        rid = str(route["id"])
        if rid in matched_static_ids:
            continue
        items.append(
            {
                "run_id": resolved_run_id,
                "method": _normalize_report_method(str(route.get("method") or "ALL")),
                "path_pattern": _normalize_static_pattern(str(route.get("path") or "/")),
                "status_code": None,
                "observed_count": 0,
                "status": "static_unobserved",
                "route_node_id": rid,
                "mismatches": [],
            }
        )

    counts = {
        "matched": sum(1 for it in items if it["status"] == "matched"),
        "static_unobserved": sum(1 for it in items if it["status"] == "static_unobserved"),
        "observed_only": sum(1 for it in items if it["status"] == "observed_only"),
    }
    return {
        "run_id": resolved_run_id,
        "format": resolved_format,
        "revision": catalog.get("revision"),
        "items": items,
        "counts": counts,
        "sanitized_secrets_dropped": True,
    }


def compare_observed_routes(
    store: GraphStore,
    root: Path,
    *,
    run_id: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    use_source_policy: bool = True,
    observed_shapes: dict[str, Any] | None = None,
    method: str | None = None,
    module: str | None = None,
    q: str | None = None,
    limit: int = 500,
) -> dict[str, Any]:
    """Chạy đối chiếu đầy đủ route tĩnh vs quan sát HTTP cho `run_id`, có lọc `SourcePolicy`."""
    from nexgraph_engine.analysis.routes.catalog import list_routes

    effective_keep = keep_file
    if effective_keep is None and use_source_policy:
        effective_keep = SourcePolicy(root, store.last_exclude()).allows
    catalog = list_routes(
        store,
        root,
        keep_file=effective_keep,
        method=method,
        module=module,
        q=q,
        limit=limit,
        drift=True,
        view="observed_diff",
        run_id=run_id,
        observed_shapes=observed_shapes,
    )
    return dict(catalog["observed_diff"])
