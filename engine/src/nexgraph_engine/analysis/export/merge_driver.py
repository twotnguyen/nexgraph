"""Git 3-way semantic JSON merge driver for `graph.json` (`%O %A %B`).

Prevents phantom node resurrection (#2418) by tracking intentional deletions against
the common ancestor (`%O`), prunes dangling edges and missing hyperedge members,
and atomically writes the merged graph to `%A` (`ours_path`).
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from contextlib import suppress
from pathlib import Path
from typing import Any

MAX_GRAPH_JSON_BYTES = 100 * 1024 * 1024  # 100 MiB safety guard


def _load_graph_json(path: Path, label: str) -> dict[str, Any] | None:
    try:
        st = path.stat()
    except OSError as exc:
        print(f"nexgraph merge-driver: cannot stat {label} ({path}): {exc}", file=sys.stderr)
        return None
    if st.st_size > MAX_GRAPH_JSON_BYTES:
        print(
            f"nexgraph merge-driver: {label} exceeds {MAX_GRAPH_JSON_BYTES} bytes ({st.st_size})",
            file=sys.stderr,
        )
        return None
    try:
        raw = path.read_bytes()
    except OSError as exc:
        print(f"nexgraph merge-driver: cannot read {label} ({path}): {exc}", file=sys.stderr)
        return None
    if len(raw) > MAX_GRAPH_JSON_BYTES:
        print(f"nexgraph merge-driver: {label} exceeds {MAX_GRAPH_JSON_BYTES} bytes", file=sys.stderr)
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        print(f"nexgraph merge-driver: invalid JSON in {label}: {exc}", file=sys.stderr)
        return None
    if not isinstance(data, dict):
        print(f"nexgraph merge-driver: {label} root must be a JSON object", file=sys.stderr)
        return None
    return data


def _edge_list_key(data: dict[str, Any]) -> str:
    if "links" in data:
        return "links"
    if "edges" in data:
        return "edges"
    return "links"


def _extract_list(data: dict[str, Any], key: str, label: str, *, required: bool = False) -> list[dict[str, Any]] | None:
    if key not in data:
        return [] if not required else None
    val = data[key]
    if not isinstance(val, list):
        print(f"nexgraph merge-driver: {label}.{key} must be a JSON array", file=sys.stderr)
        return None
    out: list[dict[str, Any]] = []
    for item in val:
        if not isinstance(item, dict):
            print(f"nexgraph merge-driver: non-object entry in {label}.{key}", file=sys.stderr)
            return None
        out.append(item)
    return out


def _index_nodes(items: list[dict[str, Any]], label: str) -> dict[str, dict[str, Any]] | None:
    out: dict[str, dict[str, Any]] = {}
    for item in items:
        raw_id = item.get("id")
        if raw_id is None or str(raw_id) == "":
            print(f"nexgraph merge-driver: node missing id in {label}", file=sys.stderr)
            return None
        out[str(raw_id)] = item
    return out


def _edge_key(edge: dict[str, Any]) -> tuple[str, str, str] | None:
    src = edge.get("source")
    dst = edge.get("target")
    if src is None or dst is None:
        return None
    rel = str(edge.get("relation") or edge.get("type") or "")
    return (str(src), str(dst), rel)


def _index_edges(items: list[dict[str, Any]], label: str) -> dict[tuple[str, str, str], dict[str, Any]] | None:
    out: dict[tuple[str, str, str], dict[str, Any]] = {}
    for item in items:
        key = _edge_key(item)
        if key is None:
            print(f"nexgraph merge-driver: edge missing source/target in {label}", file=sys.stderr)
            return None
        out[key] = item
    return out


def _hyperedge_key(item: dict[str, Any]) -> str:
    raw_id = item.get("id")
    if raw_id is not None and str(raw_id).strip():
        return str(raw_id)
    nodes = sorted(str(n) for n in item.get("nodes", []) if n is not None)
    return f"{item.get('label', '')}|{item.get('relation', '')}|{'|'.join(nodes)}"


def _index_hyperedges(items: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {_hyperedge_key(item): item for item in items}


def _merge_both_added(ours: dict[str, Any], theirs: dict[str, Any]) -> dict[str, Any]:
    """Both branches independently added the same entity: preserve superset of attributes, prefer richer/ours."""
    if len(theirs) > len(ours):
        merged = dict(ours)
        for k, v in theirs.items():
            if k not in merged or merged[k] is None or merged[k] == "":
                merged[k] = v
        # Keep non-empty ours values on conflict so ours wins predictably
        for k, v in ours.items():
            if v is not None and v != "":
                merged[k] = v
        return merged
    merged = dict(theirs)
    merged.update(ours)
    return merged


def _merge_dict_3way(
    base: dict[str, Any],
    ours: dict[str, Any],
    theirs: dict[str, Any],
    entity_desc: str,
) -> dict[str, Any]:
    if ours == base:
        return dict(theirs)
    if theirs == base:
        return dict(ours)
    if ours == theirs:
        return dict(ours)
    merged: dict[str, Any] = {}
    conflicts: list[str] = []
    all_keys = list(dict.fromkeys([*base.keys(), *ours.keys(), *theirs.keys()]))
    for k in all_keys:
        in_o, in_a, in_b = k in base, k in ours, k in theirs
        vo, va, vb = base.get(k), ours.get(k), theirs.get(k)
        if in_a and in_b:
            if va == vb:
                merged[k] = va
            elif in_o and va == vo:
                merged[k] = vb
            elif in_o and vb == vo:
                merged[k] = va
            else:
                merged[k] = va
                conflicts.append(k)
        elif in_a and not in_b:
            if not in_o:
                merged[k] = va
            elif va != vo:
                merged[k] = va
                conflicts.append(k)
            # else deleted intentionally in theirs
        elif in_b and not in_a:
            if not in_o:
                merged[k] = vb
            elif vb != vo:
                # modified in theirs, deleted in ours -> ours wins
                conflicts.append(k)
            # else deleted intentionally in ours
    if conflicts:
        print(
            f"nexgraph merge-driver: conflict on {entity_desc} keys={conflicts}; keeping ours",
            file=sys.stderr,
        )
    return merged


def _merge_maps_3way(
    base_map: dict[Any, dict[str, Any]],
    ours_map: dict[Any, dict[str, Any]],
    theirs_map: dict[Any, dict[str, Any]],
    kind: str,
) -> dict[Any, dict[str, Any]]:
    result: dict[Any, dict[str, Any]] = {}
    all_keys = sorted(set(base_map) | set(ours_map) | set(theirs_map))
    for key in all_keys:
        in_o = key in base_map
        in_a = key in ours_map
        in_b = key in theirs_map
        if in_a and in_b:
            if in_o:
                result[key] = _merge_dict_3way(base_map[key], ours_map[key], theirs_map[key], f"{kind} {key!r}")
            else:
                result[key] = _merge_both_added(ours_map[key], theirs_map[key])
        elif in_a and not in_b:
            # Present in base => intentionally deleted in theirs => DO NOT resurrect (#2418)
            if not in_o:
                result[key] = dict(ours_map[key])
        elif in_b and not in_a and not in_o:
            # Added in theirs (if in_o, intentionally deleted in ours => DO NOT resurrect #2418)
            result[key] = dict(theirs_map[key])
        # Present only in base => deleted in both
    return result


def _merge_hyperedge_members(
    base_h: dict[str, Any] | None,
    ours_h: dict[str, Any] | None,
    theirs_h: dict[str, Any] | None,
    merged_h: dict[str, Any],
    live_nodes: set[str],
) -> list[str]:
    if base_h is not None and ours_h is not None and theirs_h is not None:
        bo = {str(n) for n in base_h.get("nodes", []) if n is not None}
        ba = {str(n) for n in ours_h.get("nodes", []) if n is not None}
        bb = {str(n) for n in theirs_h.get("nodes", []) if n is not None}
        deleted = (bo - ba) | (bo - bb)
        combined = (ba | bb) - deleted
        return sorted(n for n in combined if n in live_nodes)
    raw_nodes = merged_h.get("nodes")
    if not isinstance(raw_nodes, list):
        return []
    seen: list[str] = []
    for n in raw_nodes:
        nid = str(n)
        if nid in live_nodes and nid not in seen:
            seen.append(nid)
    return seen


def _atomic_write_json(target: Path, payload: dict[str, Any]) -> None:
    encoded = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as fh:
            tmp_path = Path(fh.name)
            fh.write(encoded)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            with suppress(OSError):
                tmp_path.unlink(missing_ok=True)


def merge_graph_json(base_path: Path, ours_path: Path, theirs_path: Path) -> int:
    """Perform a 3-way semantic JSON merge of `%O %A %B` and atomically update `%A`.

    Returns `0` on success, or `1` on invalid/unreadable input without modifying `ours_path`.
    """
    base_data = _load_graph_json(Path(base_path), "base(%O)")
    ours_data = _load_graph_json(Path(ours_path), "ours(%A)")
    theirs_data = _load_graph_json(Path(theirs_path), "theirs(%B)")
    if base_data is None or ours_data is None or theirs_data is None:
        return 1

    base_nodes_raw = _extract_list(base_data, "nodes", "base(%O)")
    ours_nodes_raw = _extract_list(ours_data, "nodes", "ours(%A)")
    theirs_nodes_raw = _extract_list(theirs_data, "nodes", "theirs(%B)")
    if base_nodes_raw is None or ours_nodes_raw is None or theirs_nodes_raw is None:
        return 1

    base_nodes = _index_nodes(base_nodes_raw, "base(%O)")
    ours_nodes = _index_nodes(ours_nodes_raw, "ours(%A)")
    theirs_nodes = _index_nodes(theirs_nodes_raw, "theirs(%B)")
    if base_nodes is None or ours_nodes is None or theirs_nodes is None:
        return 1

    edge_key_out = _edge_list_key(ours_data)
    base_edges_raw = _extract_list(base_data, _edge_list_key(base_data), "base(%O)")
    ours_edges_raw = _extract_list(ours_data, edge_key_out, "ours(%A)")
    theirs_edges_raw = _extract_list(theirs_data, _edge_list_key(theirs_data), "theirs(%B)")
    if base_edges_raw is None or ours_edges_raw is None or theirs_edges_raw is None:
        return 1

    base_edges = _index_edges(base_edges_raw, "base(%O)")
    ours_edges = _index_edges(ours_edges_raw, "ours(%A)")
    theirs_edges = _index_edges(theirs_edges_raw, "theirs(%B)")
    if base_edges is None or ours_edges is None or theirs_edges is None:
        return 1

    has_hyperedges_field = any("hyperedges" in d for d in (base_data, ours_data, theirs_data))
    base_he_raw = _extract_list(base_data, "hyperedges", "base(%O)")
    ours_he_raw = _extract_list(ours_data, "hyperedges", "ours(%A)")
    theirs_he_raw = _extract_list(theirs_data, "hyperedges", "theirs(%B)")
    if base_he_raw is None or ours_he_raw is None or theirs_he_raw is None:
        return 1

    base_he = _index_hyperedges(base_he_raw)
    ours_he = _index_hyperedges(ours_he_raw)
    theirs_he = _index_hyperedges(theirs_he_raw)

    # 1. 3-way merge nodes (no phantom resurrection)
    merged_nodes_map = _merge_maps_3way(base_nodes, ours_nodes, theirs_nodes, "node")
    live_node_ids = set(merged_nodes_map.keys())

    # 2. 3-way merge edges + prune dangling endpoints
    merged_edges_map = _merge_maps_3way(base_edges, ours_edges, theirs_edges, "edge")
    merged_edges = [
        edge
        for (src, dst, _rel), edge in merged_edges_map.items()
        if src in live_node_ids and dst in live_node_ids
    ]

    # 3. 3-way merge hyperedges + prune missing members + drop empty
    merged_he_map = _merge_maps_3way(base_he, ours_he, theirs_he, "hyperedge")
    merged_hyperedges: list[dict[str, Any]] = []
    for key, he in merged_he_map.items():
        pruned_nodes = _merge_hyperedge_members(
            base_he.get(key), ours_he.get(key), theirs_he.get(key), he, live_node_ids
        )
        if not pruned_nodes:
            continue
        item = dict(he)
        item["nodes"] = pruned_nodes
        merged_hyperedges.append(item)

    # 4. Assemble output preserving metadata keys with 3-way merge
    structural_keys = {"nodes", "links", "edges", "hyperedges"}
    base_meta = {k: v for k, v in base_data.items() if k not in structural_keys}
    ours_meta = {k: v for k, v in ours_data.items() if k not in structural_keys}
    theirs_meta = {k: v for k, v in theirs_data.items() if k not in structural_keys}
    out: dict[str, Any] = _merge_dict_3way(base_meta, ours_meta, theirs_meta, "metadata")
    out["nodes"] = list(merged_nodes_map.values())
    out[edge_key_out] = merged_edges
    if has_hyperedges_field or merged_hyperedges:
        out["hyperedges"] = merged_hyperedges

    try:
        _atomic_write_json(Path(ours_path), out)
    except OSError as exc:
        print(f"nexgraph merge-driver: failed to write {ours_path}: {exc}", file=sys.stderr)
        return 1
    return 0
