"""Architecture Atlas 2D & hành trình kiến trúc theo cảnh (`G045` / `B12`).

Tạo `AtlasGraphPayload` tất định với tọa độ phân tầng 2D tách rời khỏi dữ liệu cảnh,
đánh dấu bằng chứng cạnh import/call (`archify #1421`), bảo toàn ID thành viên qua các
bộ lọc / chế độ hiển thị (`2d` / `list`, tắt WebGL, giảm chuyển động) và lọc nghiêm ngặt
qua `SourcePolicy`. Tuyệt đối không import `analysis.query.*` để tránh vòng phụ thuộc gói.
"""
from __future__ import annotations

import math
import re
import sqlite3
import time
import tracemalloc
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Sequence
from typing import Any, Literal

from nexgraph_engine.analysis.arch.builder import (
    LINK_TYPES,
    UnknownBlock,
    canonical_block_id,
    compute_edge_set_hash,
    get_snapshot_cache,
)
from nexgraph_engine.analysis.arch.map import MAX_EDGES, _assign_file_nodes, _build_dir_tree
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.ids import EXTERNAL_FILE, EXTERNAL_LABEL
from nexgraph_engine.core.text.sanitize import escape_display_identifier

AtlasMode = Literal["2d", "3d", "list"]
_VALID_MODES = frozenset({"2d", "3d", "list"})
_VALID_LOCALES = frozenset({"vi", "en"})
_ALLOWED_RELATIONS = frozenset({
    "IMPORTS",
    "CALLS",
    "INHERITS",
    "IMPLEMENTS",
    "REFERENCES",
    "USES_TYPE",
    "DEPENDS_ON",
    "COMPOSES",
    "NAVIGATES_TO",
    "HTTP_CALLS",
    "HANDLES",
    "SEMANTIC_RELATED",
})


def _resolve_keep_fn(
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> Callable[[str], bool] | None:
    if source is not None and keep_file is not None:
        return lambda rel: source.allows(rel) and keep_file(rel)
    if source is not None:
        return source.allows
    return keep_file


def _allows_ref(conn: sqlite3.Connection, source: SourcePolicy, ref: str) -> bool:
    clean = ref.strip()
    if not clean:
        return True
    kind, _, value = clean.partition(":")
    if kind in ("dir", "file"):
        if value == EXTERNAL_FILE:
            return True
        return source.allows(value, directory=(kind == "dir"))
    if kind == "more" and value:
        return _allows_ref(conn, source, value)
    if kind == "com" and value.isascii() and value.isdigit() and len(value) <= 10:
        rows = conn.execute(
            "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON n.ma_tep = t.ma_tep"
            " WHERE n.ma_khoi = ?",
            (int(value),),
        ).fetchall()
        return all(source.allows(str(row[0])) for row in rows if row[0] != EXTERNAL_FILE)
    row = conn.execute(
        "SELECT n.loai_nut, n.id_nut, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.id_nut = ? LIMIT 1",
        (clean,),
    ).fetchone()
    if row is not None:
        if row[0] == "directory":
            return source.allows(str(row[1]).removesuffix("#directory"), directory=True)
        if row[2] is not None and row[2] != EXTERNAL_FILE:
            return source.allows(str(row[2]))
        return True
    if "::" in clean:
        rel_part = clean.split("::", 1)[0].replace("\\", "/")
        if rel_part and rel_part != EXTERNAL_FILE:
            return source.allows(rel_part)
    if "/" in clean or "." in clean:
        return source.allows(clean.replace("\\", "/"))
    return True


def _normalize_community_filter(
    conn: sqlite3.Connection,
    community_filter: str | int | Sequence[str | int] | None,
    source: SourcePolicy | None,
) -> set[str] | None:
    if community_filter is None:
        return None
    raw_items: list[str | int]
    if isinstance(community_filter, (str, int)):
        raw_items = [community_filter]
    else:
        raw_items = list(community_filter)
    out: set[str] = set()
    for item in raw_items:
        text = str(item).strip()
        if not text:
            continue
        cid = text if text.startswith("com:") else f"com:{text}"
        if source is not None and not _allows_ref(conn, source, cid):
            raise protected_source()
        out.add(cid)
    return out or None


def _normalize_relation_filter(relation_filter: Iterable[str] | str | None) -> tuple[str, ...]:
    if relation_filter is None:
        return LINK_TYPES
    raw = [p.strip().upper() for p in relation_filter.split(",") if p.strip()] if isinstance(relation_filter, str) else [
        str(p).strip().upper() for p in relation_filter if str(p).strip()
    ]
    if not raw:
        return LINK_TYPES
    invalid = [r for r in raw if r not in _ALLOWED_RELATIONS]
    if invalid:
        raise ValueError(f"Loại quan hệ Atlas không hợp lệ: {', '.join(invalid)}")
    return tuple(sorted(set(raw)))


def _load_file_communities(
    conn: sqlite3.Connection,
    allowed_file_set: set[str],
    comm_names: dict[int, str],
) -> tuple[dict[str, Counter[int]], dict[int, str]]:
    """Đọc toàn bộ cộng đồng mà mỗi tệp tham gia (từ nút file và nút ký hiệu), loại cộng đồng chứa tệp bị ẩn."""
    raw_comm_files: dict[int, set[str]] = defaultdict(set)
    file_votes: dict[str, Counter[int]] = defaultdict(Counter)
    all_rows = conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.ma_khoi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi IS NOT NULL"
    ).fetchall()
    for rel_raw, cid_raw in all_rows:
        rel = str(rel_raw)
        cid = int(cid_raw)
        raw_comm_files[cid].add(rel)

    allowed_comms: set[int] = {
        cid for cid, paths in raw_comm_files.items() if paths and paths <= allowed_file_set
    }
    for rel_raw, cid_raw in all_rows:
        rel = str(rel_raw)
        cid = int(cid_raw)
        if rel in allowed_file_set and cid in allowed_comms:
            file_votes[rel][cid] += 1

    filtered_names = {cid: name for cid, name in comm_names.items() if cid in allowed_comms}
    return file_votes, filtered_names


def _expand_atlas_nodes(
    files: list[str],
    symbols: Counter[str],
    base: str,
    detail: int,
) -> tuple[set[tuple[str, bool]], Counter[str], bool]:
    import heapq

    children, n_files = _build_dir_tree(files, base)

    def collapse(path: str, is_dir: bool) -> tuple[str, bool]:
        while is_dir and len(children[path]) == 1:
            path, is_dir = children[path][0]
        return path, is_dir

    def expand(path: str) -> list[tuple[str, bool]]:
        return sorted({collapse(p, d) for p, d in children[path]})

    nodes_now = expand(base)
    truncated = False
    if len(nodes_now) > detail:
        def weight(item: tuple[str, bool]) -> int:
            p, d = item
            return sum(symbols[f] for f in files if f.startswith(p + "/")) if d else symbols[p]

        nodes_now = sorted(sorted(nodes_now), key=lambda it: -weight(it))[:detail]
        truncated = True

    heap = [(-n_files[p], p) for p, d in nodes_now if d]
    heapq.heapify(heap)
    chosen = set(nodes_now)
    while heap:
        _, path = heapq.heappop(heap)
        kids = expand(path)
        if len(chosen) - 1 + len(kids) > detail:
            continue
        chosen.discard((path, True))
        for k in kids:
            chosen.add(k)
            if k[1]:
                heapq.heappush(heap, (-n_files[k[0]], k[0]))
    return chosen, n_files, truncated


def _aggregate_edges_with_evidence(
    conn: sqlite3.Connection,
    *,
    node_of: dict[str, str],
    allowed_file_set: set[str],
    relations: tuple[str, ...],
) -> list[dict[str, Any]]:
    """Trích cạnh import/call giữa các khối Atlas kèm marker bằng chứng nguồn (`archify #1421`)."""
    marks = ",".join("?" * len(relations))
    rows = conn.execute(
        f"SELECT ts.duong_dan_tuong_doi AS src_file,"
        f" td.duong_dan_tuong_doi AS dst_file,"
        f" c.loai_canh AS relation,"
        f" c.muc_tin_cay AS confidence,"
        f" c.nguon_goc AS origin,"
        f" c.dong_bang_chung AS ev_line,"
        f" c.ma_canh AS edge_id"
        f" FROM canh c"
        f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks}) AND ns.ma_tep <> nd.ma_tep",
        relations,
    ).fetchall()

    weights: Counter[tuple[str, str, str]] = Counter()
    ev_counts: Counter[tuple[str, str, str]] = Counter()
    best_anchor: dict[tuple[str, str, str], tuple[int, str, int, int]] = {}

    for src_file_raw, dst_file_raw, rel_raw, conf_raw, origin_raw, ev_line_raw, edge_id_raw in rows:
        src_file = str(src_file_raw)
        dst_file = str(dst_file_raw)
        if src_file not in allowed_file_set or dst_file not in allowed_file_set:
            continue
        src_block = node_of.get(src_file)
        dst_block = node_of.get(dst_file)
        if not src_block or not dst_block or src_block == dst_block:
            continue

        relation = str(rel_raw)
        key = (src_block, dst_block, relation)
        weights[key] += 1

        confidence = str(conf_raw)
        origin = str(origin_raw)
        ev_line = int(ev_line_raw) if ev_line_raw is not None else None
        is_grounded = (
            ev_line is not None
            and src_file != EXTERNAL_FILE
            and dst_file != EXTERNAL_FILE
            and origin != "llm"
            and confidence != "AMBIGUOUS"
        )
        if is_grounded and ev_line is not None:
            ev_counts[key] += 1
            rank = 0 if confidence == "EXTRACTED" else 1
            cand = (rank, src_file, ev_line, int(edge_id_raw))
            prev = best_anchor.get(key)
            if prev is None or cand < prev:
                best_anchor[key] = cand

    aggregated: list[dict[str, Any]] = []
    for key, w in weights.items():
        src_block, dst_block, relation = key
        anchor = best_anchor.get(key)
        has_evidence = anchor is not None
        aggregated.append({
            "source": src_block,
            "target": dst_block,
            "relation": relation,
            "weight": int(w),
            "has_evidence": has_evidence,
            "evidence_file": anchor[1] if anchor is not None else None,
            "evidence_line": anchor[2] if anchor is not None else None,
            "evidence_count": int(ev_counts[key]),
            "evidence_marker": "grounded" if has_evidence else "missing",
        })

    aggregated.sort(
        key=lambda e: (-e["weight"], not e["has_evidence"], e["source"], e["target"], e["relation"])
    )
    return aggregated


_ATLAS_TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9_]+")


def _atlas_node_role(node_id: str, label: str, in_weight: int, out_weight: int) -> str:
    raw = f"{node_id} {label}".lower()
    tokens = {t for seg in _ATLAS_TOKEN_SPLIT_RE.split(raw) if seg for t in (seg, *seg.split("_")) if t}
    if tokens & {"test", "tests", "spec", "specs", "__tests__"}:
        return "tests"
    if tokens & {"screen", "screens", "page", "pages", "view", "views", "widget", "widgets", "ui", "component", "components", "controller", "controllers", "route", "routes", "router", "routers", "api"}:
        return "presentation"
    if tokens & {"service", "services", "usecase", "usecases", "application", "handler", "handlers", "workflow", "workflows", "auth"}:
        return "application"
    if tokens & {"domain", "entity", "entities", "model", "models", "core", "schema", "schemas"}:
        return "domain"
    if tokens & {"repo", "repos", "repository", "repositories", "store", "stores", "db", "database", "databases", "sql", "migration", "migrations", "storage"}:
        return "data"
    if tokens & {"infra", "infrastructure", "adapter", "adapters", "config", "configs", "queue", "worker", "workers", "client", "clients"}:
        return "infrastructure"
    if in_weight > 0 and out_weight > 0:
        return "bridge"
    if in_weight > 0:
        return "core"
    return "leaf"


def _resolve_selected_id(
    raw_selected: str | None,
    node_ids: set[str],
    file_to_block: dict[str, str],
) -> str | None:
    if not raw_selected or not raw_selected.strip():
        return None
    cleaned = canonical_block_id(raw_selected)
    if cleaned in node_ids:
        return cleaned
    if cleaned.endswith("#file"):
        cand = f"file:{cleaned[:-5]}"
        if cand in node_ids:
            return cand
        cleaned = cand
    elif cleaned.endswith("#directory"):
        cand = f"dir:{cleaned[:-10]}"
        if cand in node_ids:
            return cand
        cleaned = cand
    elif "::" in cleaned:
        cleaned = f"file:{cleaned.split('::', 1)[0]}"

    if cleaned in node_ids:
        return cleaned
    if cleaned.startswith("file:"):
        rel = cleaned[5:]
        if rel in file_to_block:
            return file_to_block[rel]
    if cleaned.startswith("dir:"):
        prefix = cleaned[4:].rstrip("/") + "/"
        matches = sorted(
            nid for nid in node_ids
            if nid.startswith(f"file:{prefix}") or nid.startswith(f"dir:{prefix}")
        )
        if len(matches) == 1:
            return matches[0]
    return cleaned


def _compute_atlas_layout(nodes: list[dict[str, Any]]) -> dict[str, Any]:
    """Tính tọa độ Atlas 2D vòng tròn phân tầng tất định, hoàn toàn tách khỏi dữ liệu cảnh."""
    if not nodes:
        return {
            "kind": "atlas_2d_radial",
            "coordinate_space": "normalized",
            "coords_detached_from_scenes": True,
            "sectors": [],
            "positions": {},
        }

    buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    bucket_labels: dict[str, str] = {}
    for n in nodes:
        cid = n.get("community_id") or "ungrouped"
        buckets[cid].append(n)
        if cid not in bucket_labels:
            bucket_labels[cid] = str(n.get("community_label") or cid)

    sorted_groups = sorted(
        buckets.items(),
        key=lambda kv: (-sum(int(item["file_count"]) for item in kv[1]), kv[0]),
    )
    total_nodes = len(nodes)
    tau = 2.0 * math.pi
    cursor = 0.0
    sectors: list[dict[str, Any]] = []
    positions: dict[str, dict[str, Any]] = {}

    for cid, group_nodes in sorted_groups:
        span = tau * (len(group_nodes) / total_nodes)
        start_angle = cursor
        end_angle = cursor + span
        cursor = end_angle

        ordered = sorted(
            group_nodes,
            key=lambda item: (-float(item["coupling_score"]), -int(item["symbol_count"]), item["id"]),
        )
        sectors.append({
            "community_id": None if cid == "ungrouped" else cid,
            "label": bucket_labels[cid],
            "start_angle": round(start_angle, 5),
            "end_angle": round(end_angle, 5),
            "node_count": len(ordered),
        })

        pad = min(0.08, span * 0.1) if len(sorted_groups) > 1 else 0.0
        usable_start = start_angle + pad
        usable_span = max(1e-4, span - 2.0 * pad)
        n_grp = len(ordered)
        for idx, item in enumerate(ordered):
            frac = 0.5 if n_grp == 1 else idx / max(1, n_grp - 1)
            angle = usable_start + frac * usable_span
            score = float(item["coupling_score"])
            if score > 0 and idx == 0:
                tier = 0
                radius = 0.38
            elif item["kind"] == "directory":
                tier = 1
                radius = 0.64
            else:
                tier = 2
                radius = 0.88
            positions[item["id"]] = {
                "x": round(radius * math.cos(angle), 5),
                "y": round(radius * math.sin(angle), 5),
                "angle": round(angle, 5),
                "radius": radius,
                "tier": tier,
            }

    return {
        "kind": "atlas_2d_radial",
        "coordinate_space": "normalized",
        "coords_detached_from_scenes": True,
        "sectors": sectors,
        "positions": positions,
    }


def _build_stop_scenes(
    *,
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    visible_map: dict[str, bool],
    resolved_selected_id: str | None,
    filters_snapshot: dict[str, Any],
    locale: str,
) -> list[dict[str, Any]]:
    """Dựng 3 cảnh dừng hành trình kiến trúc tách rời tọa độ layout (`G045` Bước 02)."""
    en = locale == "en"
    node_ids_set = {n["id"] for n in nodes}

    overview_ids = [
        n["id"]
        for n in sorted(
            nodes,
            key=lambda x: (-int(x["file_count"]), -int(x["symbol_count"]), x["id"]),
        )[:5]
    ]

    cluster_ids: list[str] = []
    if resolved_selected_id and resolved_selected_id in node_ids_set:
        cluster_ids.append(resolved_selected_id)
        neighbors: set[str] = set()
        for e in edges:
            if e["source"] == resolved_selected_id:
                neighbors.add(e["target"])
            elif e["target"] == resolved_selected_id:
                neighbors.add(e["source"])
        for nid in sorted(neighbors):
            if nid not in cluster_ids and len(cluster_ids) < 5:
                cluster_ids.append(nid)
    for n in sorted(
        nodes,
        key=lambda x: (0 if x.get("community_id") else 1, -int(x["symbol_count"]), x["id"]),
    ):
        if n["id"] not in cluster_ids and len(cluster_ids) < 5:
            cluster_ids.append(n["id"])

    hotspot_ids = [
        n["id"]
        for n in sorted(
            nodes,
            key=lambda x: (-float(x["coupling_score"]), -int(x["symbol_count"]), x["id"]),
        )[:5]
    ]

    def _scene(
        scene_id: str,
        order: int,
        title_vi: str,
        title_en: str,
        focus_ids: list[str],
        view_direction: str,
    ) -> dict[str, Any]:
        hidden_targets = [nid for nid in focus_ids if not visible_map.get(nid, False)]
        hidden_reason: str | None = None
        if hidden_targets:
            joined = ", ".join(hidden_targets[:3])
            hidden_reason = (
                f"Stop targets hidden by active filter: {joined}. Reset filters to restore."
                if en
                else f"Điểm dừng đang bị ẩn bởi bộ lọc hiện tại: {joined}. Đặt lại bộ lọc để hiển thị."
            )
        return {
            "scene_id": scene_id,
            "order": order,
            "title": title_en if en else title_vi,
            "focus_node_ids": focus_ids,
            "stop_ids": list(focus_ids),
            "selection_id": resolved_selected_id,
            "filters": dict(filters_snapshot),
            "view_direction": view_direction,
            "hidden_reason": hidden_reason,
            "reset_available": bool(hidden_targets),
        }

    return [
        _scene(
            "scene-1-overview",
            1,
            "Bức tranh toàn cảnh Atlas",
            "Atlas Architecture Overview",
            overview_ids,
            "radial-overview",
        ),
        _scene(
            "scene-2-clusters",
            2,
            "Cụm kiến trúc & Điểm dừng chọn",
            "Architectural Clusters & Focus Stop",
            cluster_ids,
            "cluster-focus",
        ),
        _scene(
            "scene-3-hotspots",
            3,
            "Điểm nóng phụ thuộc & Bằng chứng",
            "Coupling Hotspots & Evidence",
            hotspot_ids,
            "hotspot-evidence",
        ),
    ]


def _resolve_active_scene_id(scene_id: str | None, scenes: list[dict[str, Any]]) -> str | None:
    if scene_id is None or not str(scene_id).strip():
        return scenes[0]["scene_id"] if scenes else None
    raw = str(scene_id).strip()
    for sc in scenes:
        if sc["scene_id"] == raw or str(sc["order"]) == raw or sc["scene_id"].startswith(f"scene-{raw}-"):
            return str(sc["scene_id"])
    return raw


def build_atlas(
    conn: sqlite3.Connection,
    *,
    parent: str | None = None,
    detail: int = 400,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    mode: AtlasMode | None = None,
    webgl_available: bool = True,
    reduced_motion: bool = False,
    selected_id: str | None = None,
    scene_id: str | None = None,
    community_filter: str | int | Sequence[str | int] | None = None,
    relation_filter: Iterable[str] | str | None = None,
    search_query: str | None = None,
    evidence_only: bool = False,
    locale: str = "vi",
) -> dict[str, Any]:
    """Dựng `AtlasGraphPayload` 2D/danh sách với marker bằng chứng cạnh và bộ cảnh kiến trúc."""
    t0 = time.perf_counter()
    if locale not in _VALID_LOCALES:
        raise ValueError(f"Ngôn ngữ không hợp lệ: {locale!r}")
    if mode is not None and mode not in _VALID_MODES:
        raise ValueError(f"Chế độ Atlas không hợp lệ: {mode!r}")
    if detail < 1:
        raise ValueError(f"detail phải >= 1, nhận {detail}")

    eff_mode: AtlasMode = mode if mode is not None else ("2d" if webgl_available else "list")
    en = locale == "en"
    keep = _resolve_keep_fn(source, keep_file)
    sanitize = source is not None

    if source is not None and parent and not _allows_ref(conn, source, parent):
        raise protected_source()
    if source is not None and selected_id and not _allows_ref(conn, source, selected_id):
        raise protected_source()

    comm_filter_set = _normalize_community_filter(conn, community_filter, source)
    relations = _normalize_relation_filter(relation_filter)

    kind, _, base = (parent or "").partition(":")
    if parent and kind != "dir":
        raise UnknownBlock(parent)

    snap = get_snapshot_cache(conn)
    all_files = [f for f in snap.files if keep is None or f == EXTERNAL_FILE or keep(f)]
    allowed_file_set = set(all_files)
    files = [f for f in all_files if f.startswith(base + "/")] if parent else all_files
    if parent and not files:
        raise UnknownBlock(parent)

    chosen, n_files, truncated = _expand_atlas_nodes(files, snap.symbols, base, detail)
    node_of, members = _assign_file_nodes(files, chosen, base)
    file_votes, comm_names = _load_file_communities(conn, allowed_file_set, snap.comm_name)

    all_edges = _aggregate_edges_with_evidence(
        conn,
        node_of=node_of,
        allowed_file_set=allowed_file_set,
        relations=relations,
    )

    in_weights: Counter[str] = Counter()
    out_weights: Counter[str] = Counter()
    for e in all_edges:
        out_weights[e["source"]] += int(e["weight"])
        in_weights[e["target"]] += int(e["weight"])

    search_needle = (search_query or "").strip().casefold()
    nodes_out: list[dict[str, Any]] = []
    visible_map: dict[str, bool] = {}

    for p, d in sorted(chosen, key=lambda it: (-n_files[it[0]] if it[1] else -1, it[0])):
        nid = f"{'dir' if d else 'file'}:{p}"
        fs = members[nid]
        votes: Counter[int] = Counter()
        for f in fs:
            votes.update(file_votes.get(f, ()))
        sorted_cids = sorted(votes, key=lambda k: (-votes[k], k))
        primary_cid = f"com:{sorted_cids[0]}" if sorted_cids else None
        all_comm_ids = [f"com:{cid}" for cid in sorted_cids]
        comm_label = comm_names.get(sorted_cids[0]) if sorted_cids else None
        raw_label = EXTERNAL_LABEL if p == EXTERNAL_FILE else (p[len(base) + 1 :] if base else p)
        label = escape_display_identifier(raw_label) if sanitize else raw_label
        if comm_label is not None and sanitize:
            comm_label = escape_display_identifier(comm_label)

        hidden_reasons: list[str] = []
        if comm_filter_set is not None and not (set(all_comm_ids) & comm_filter_set):
            hidden_reasons.append("community_filter")
        if search_needle and search_needle not in nid.casefold() and search_needle not in label.casefold():
            hidden_reasons.append("search_query")
        is_visible = len(hidden_reasons) == 0
        visible_map[nid] = is_visible

        in_w = int(in_weights[nid])
        out_w = int(out_weights[nid])
        nodes_out.append({
            "id": nid,
            "canonical_id": nid,
            "label": label,
            "kind": "directory" if d else "file",
            "community_id": primary_cid,
            "community_ids": all_comm_ids,
            "community_label": comm_label,
            "file_count": len(fs),
            "symbol_count": int(sum(snap.symbols[f] for f in fs)),
            "coupling_score": float(in_w + out_w),
            "role": _atlas_node_role(nid, label, in_w, out_w),
            "visible": is_visible,
            "hidden_reason": ",".join(hidden_reasons) if hidden_reasons else None,
            "drillable": d,
        })

    node_by_id = {n["id"]: n for n in nodes_out}
    resolved_selected_id = _resolve_selected_id(selected_id, set(node_by_id), node_of)
    selected_node = node_by_id.get(resolved_selected_id) if resolved_selected_id else None

    selected_hidden_reason: str | None = None
    if selected_id and selected_node is None:
        selected_hidden_reason = (
            f"Selected node '{selected_id}' is not present in the current Atlas scope."
            if en
            else f"Không tìm thấy nút đã chọn '{selected_id}' trong phạm vi Atlas hiện tại."
        )
    elif selected_node is not None and not selected_node["visible"]:
        reason_code = selected_node.get("hidden_reason") or "filter"
        selected_hidden_reason = (
            f"Selected node '{selected_node['label']}' is hidden by active filter ({reason_code}). Reset filters to restore."
            if en
            else f"Nút đã chọn '{selected_node['label']}' đang bị ẩn bởi bộ lọc ({reason_code}). Đặt lại bộ lọc để hiển thị lại."
        )

    visible_ids = {n["id"] for n in nodes_out if n["visible"]}
    filtered_edges = [
        e for e in all_edges
        if e["source"] in visible_ids
        and e["target"] in visible_ids
        and (not evidence_only or e["has_evidence"])
    ]
    if sanitize:
        filtered_edges = [
            {
                **e,
                "evidence_file": escape_display_identifier(e["evidence_file"]) if e["evidence_file"] else None,
            }
            for e in filtered_edges
        ]

    if len(filtered_edges) > MAX_EDGES:
        filtered_edges = filtered_edges[:MAX_EDGES]
        truncated = True

    edge_set_hash = compute_edge_set_hash([
        {"source": e["source"], "target": e["target"], "types": {e["relation"]: e["weight"]}}
        for e in all_edges
    ])

    filters_snapshot = {
        "community_filter": sorted(comm_filter_set) if comm_filter_set else None,
        "relation_filter": list(relations),
        "search_query": search_query or None,
        "evidence_only": bool(evidence_only),
    }
    scenes = _build_stop_scenes(
        nodes=nodes_out,
        edges=all_edges,
        visible_map=visible_map,
        resolved_selected_id=resolved_selected_id,
        filters_snapshot=filters_snapshot,
        locale=locale,
    )
    active_scene_id = _resolve_active_scene_id(scene_id, scenes)
    layout = _compute_atlas_layout(nodes_out)

    evidence_edges_cnt = sum(1 for e in filtered_edges if e["has_evidence"])
    missing_evidence_cnt = len(filtered_edges) - evidence_edges_cnt
    build_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    clean_comm_labels = {
        f"com:{cid}": (escape_display_identifier(name) if sanitize else name)
        for cid, name in sorted(comm_names.items())
    }

    return {
        "view": "atlas",
        "mode": eff_mode,
        "reduced_motion": bool(reduced_motion),
        "webgl_available": bool(webgl_available),
        "parent": {"id": parent, "label": base.rsplit("/", 1)[-1]} if parent else None,
        "nodes": nodes_out,
        "edges": filtered_edges,
        "scenes": scenes,
        "active_scene_id": active_scene_id,
        "selected_hidden_reason": selected_hidden_reason,
        "selection": {
            "requested": selected_id,
            "selected_id": resolved_selected_id,
            "found": selected_node is not None,
            "visible": bool(selected_node["visible"]) if selected_node is not None else False,
            "hidden_by_filter": bool(selected_node is not None and not selected_node["visible"]),
            "hidden_reason": selected_hidden_reason,
            "reset_available": bool(selected_node is not None and not selected_node["visible"]),
            "community_ids": list(selected_node["community_ids"]) if selected_node is not None else [],
        },
        "layout": layout,
        "community_labels": clean_comm_labels,
        "edge_set_hash": edge_set_hash,
        "totals": {
            "files": len(files),
            "nodes": len(nodes_out),
            "visible_nodes": len(visible_ids),
            "edges": len(filtered_edges),
            "all_edges": len(all_edges),
            "evidence_edges": evidence_edges_cnt,
            "missing_evidence_edges": missing_evidence_cnt,
        },
        "truncated": truncated,
        "performance": {
            "build_ms": build_ms,
            "node_count": len(nodes_out),
            "edge_count": len(filtered_edges),
            "total_files": len(files),
            "detail": detail,
            "truncated": truncated,
        },
    }


def benchmark_atlas_build(
    conn: sqlite3.Connection,
    *,
    parent: str | None = None,
    detail: int = 400,
    source: SourcePolicy | None = None,
    mode: AtlasMode = "2d",
    webgl_available: bool = True,
    reduced_motion: bool = False,
    track_memory: bool = True,
) -> dict[str, Any]:
    """Đo thực nghiệm thời gian dựng payload và đỉnh bộ nhớ Python (không ước lượng giả tạo)."""
    was_tracing = tracemalloc.is_tracing()
    started_here = False
    if track_memory and not was_tracing:
        tracemalloc.start()
        started_here = True
    try:
        t0 = time.perf_counter()
        payload = build_atlas(
            conn,
            parent=parent,
            detail=detail,
            source=source,
            mode=mode,
            webgl_available=webgl_available,
            reduced_motion=reduced_motion,
        )
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        current_bytes, peak_bytes = tracemalloc.get_traced_memory() if (track_memory and tracemalloc.is_tracing()) else (0, 0)
    finally:
        if started_here:
            tracemalloc.stop()

    totals = payload["totals"]
    return {
        "mode": payload["mode"],
        "build_ms": elapsed_ms,
        "peak_memory_bytes": int(peak_bytes),
        "current_memory_bytes": int(current_bytes),
        "node_count": int(totals["nodes"]),
        "edge_count": int(totals["edges"]),
        "total_files": int(totals["files"]),
        "evidence_edges_count": int(totals["evidence_edges"]),
        "missing_evidence_edges_count": int(totals["missing_evidence_edges"]),
        "truncated": bool(payload["truncated"]),
    }
