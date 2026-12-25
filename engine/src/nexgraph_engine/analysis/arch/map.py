"""Bản đồ toàn cảnh (F12): gộp đồ thị tệp thành tối đa `detail` nút (thư mục và tệp).

Mở dần thư mục lớn nhất cho tới khi hết chỗ; cạnh là tổng IMPORTS/CALLS thật giữa các tệp thuộc hai nút khác nhau.
Id nút dùng dạng id khối của thẻ Kiến trúc (`dir:<path>`, `file:<path>`) nên route bằng chứng sẵn có dùng lại được.
"""
from __future__ import annotations

import heapq
import posixpath
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Callable
from typing import Any

from nexgraph_engine.analysis.arch.builder import (
    UnknownBlock,
    compute_edge_set_hash,
    get_snapshot_cache,
)
from nexgraph_engine.indexing.graphify_import.mapping import EXTERNAL_FILE, EXTERNAL_LABEL

MAX_EDGES = 5000


def _build_dir_tree(files: list[str], base: str) -> tuple[dict[str, list[tuple[str, bool]]], Counter[str]]:
    """Cây thư mục của phạm vi: đường dẫn thư mục -> các con trực tiếp (thư mục hoặc tệp), số tệp bên dưới."""
    children: dict[str, list[tuple[str, bool]]] = defaultdict(list)
    n_files: Counter[str] = Counter()
    seen_dirs: set[str] = set()
    for f in files:
        d = posixpath.dirname(f)
        children[d].append((f, False))
        chain = []
        while d != base and d not in seen_dirs:
            seen_dirs.add(d)
            chain.append(d)
            d = posixpath.dirname(d)
        for c in chain:
            children[posixpath.dirname(c)].append((c, True))
        d = posixpath.dirname(f)
        while True:
            n_files[d] += 1
            if d == base or d == "":
                break
            d = posixpath.dirname(d)
    return children, n_files


def _assign_file_nodes(
    files: list[str], chosen: set[tuple[str, bool]], base: str,
) -> tuple[dict[str, str], dict[str, list[str]]]:
    """Ánh xạ tệp -> nút chứa nó: đi ngược từ tệp lên tới thư mục đã chọn."""
    chosen_dirs = {p for p, d in chosen if d}
    chosen_files = {p for p, d in chosen if not d}
    node_of: dict[str, str] = {}
    members: dict[str, list[str]] = defaultdict(list)
    for f in files:
        if f in chosen_files:
            nid = f"file:{f}"
        else:
            d = posixpath.dirname(f)
            while d and d not in chosen_dirs and d != base:
                d = posixpath.dirname(d)
            if d not in chosen_dirs:
                continue
            nid = f"dir:{d}"
        node_of[f] = nid
        members[nid].append(f)
    return node_of, members


def _file_communities(conn: sqlite3.Connection, base_comm: dict[str, int]) -> dict[str, int]:
    comm: dict[str, int] = dict(base_comm)
    # Dự phòng khi nút `file` chưa có `ma_khoi` trực tiếp: bầu theo cộng đồng phổ biến nhất của ký hiệu trong tệp.
    sym_votes: dict[str, Counter[int]] = defaultdict(Counter)
    for rel, cid in conn.execute(
            "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut <> 'file' AND n.ma_khoi IS NOT NULL"):
        if rel not in comm:
            sym_votes[rel][cid] += 1
    for rel, counts in sym_votes.items():
        comm[rel] = min(counts, key=lambda k: (-counts[k], k))
    return comm


def build_map(
    conn: sqlite3.Connection,
    parent: str | None = None,
    detail: int = 400,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> dict:
    kind, _, base = (parent or "").partition(":")
    if parent and kind != "dir":
        raise UnknownBlock(parent)
    snap = get_snapshot_cache(conn)
    all_files = [f for f in snap.files if keep_file is None or f == EXTERNAL_FILE or keep_file(f)]
    files = [f for f in all_files if f.startswith(base + "/")] if parent else all_files
    if parent and not files:
        raise UnknownBlock(parent)
    symbols = snap.symbols

    children, n_files = _build_dir_tree(files, base)

    def collapse(path: str, is_dir: bool) -> tuple[str, bool]:
        while is_dir and len(children[path]) == 1:
            path, is_dir = children[path][0]
        return path, is_dir

    def expand(path: str) -> list[tuple[str, bool]]:
        return sorted({collapse(p, d) for p, d in children[path]})

    nodes_now = expand(base)
    truncated = False
    if len(nodes_now) > detail:   # gốc có quá nhiều mục: giữ các mục nhiều symbol nhất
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

    node_of, members = _assign_file_nodes(files, chosen, base)
    comm = _file_communities(conn, snap.comm_of)
    comm_names = snap.comm_name
    out_nodes = []
    ungrouped_node_ids: list[str] = []
    for p, d in sorted(chosen, key=lambda it: (-n_files[it[0]] if it[1] else -1, it[0])):
        nid = f"{'dir' if d else 'file'}:{p}"
        fs = members[nid]
        votes = Counter(comm[f] for f in fs if f in comm)
        community = min(votes, key=lambda k: (-votes[k], k)) if votes else None
        if community is None:
            ungrouped_node_ids.append(nid)
        label = EXTERNAL_LABEL if p == EXTERNAL_FILE else (p[len(base) + 1:] if base else p)
        out_nodes.append({
            "id": nid,
            "label": label,
            "kind": "directory" if d else "file",
            "files": len(fs),
            "symbols": sum(symbols[f] for f in fs),
            "community": community,
            "community_label": comm_names.get(community) if community is not None else None,
            "drillable": d,
        })

    agg: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for a, b, t, n in snap.file_pairs:
        s, g = node_of.get(a), node_of.get(b)
        if s and g and s != g:
            agg[(s, g)][t] += n
    ranked = sorted(
        ((sum(c.values()), s, g, dict(sorted(c.items()))) for (s, g), c in agg.items()),
        key=lambda item: (-item[0], item[1], item[2]),
    )
    edges = [{"source": s, "target": g, "weight": w, "types": types} for w, s, g, types in ranked]
    edge_set_hash = compute_edge_set_hash(edges)
    if len(edges) > MAX_EDGES:
        edges, truncated = edges[:MAX_EDGES], True
    return {
        "parent": {"id": parent, "label": base.rsplit("/", 1)[-1]} if parent else None,
        "nodes": out_nodes,
        "edges": edges,
        "truncated": truncated,
        "totals": {"files": len(files), "nodes": len(out_nodes)},
        "community_labels": {str(cid): name for cid, name in sorted(comm_names.items())},
        "edge_set_hash": edge_set_hash,
        "ungrouped_count": len(ungrouped_node_ids),
        "ungrouped_node_ids": ungrouped_node_ids,
    }


def build_community_view(
    conn: sqlite3.Connection,
    community_id: int | str,
    *,
    limit: int = 200,
    include_boundary: bool = False,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Đọc thành viên, nút đại diện và (tuỳ chọn) ranh giới liên cụm cho `get_community(include_boundary=...)` (B02)."""
    raw = str(community_id).strip()
    candidate = raw[4:] if raw.startswith("com:") else raw
    if not candidate.isdigit() or len(candidate) > 10:
        raise UnknownBlock(raw)
    cid = int(candidate)
    row = conn.execute(
        "SELECT ma_khoi, ten, do_gan_ket FROM khoi_kien_truc WHERE ma_khoi = ?",
        (cid,),
    ).fetchone()
    if row is None:
        raise UnknownBlock(f"com:{cid}")

    snap = get_snapshot_cache(conn)
    label = snap.comm_name.get(cid, str(row[1]))
    cohesion = float(row[2])

    member_rows = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
        " t.duong_dan_tuong_doi AS rel_path"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi = ? ORDER BY n.ma_nut",
        (cid,),
    ).fetchall()

    allowed_members: list[dict[str, Any]] = []
    member_files: set[str] = set()
    for r in member_rows:
        rel_path = r["rel_path"]
        if rel_path is not None and rel_path != EXTERNAL_FILE and keep_file is not None and not keep_file(str(rel_path)):
            continue
        if rel_path and rel_path != EXTERNAL_FILE:
            member_files.add(str(rel_path))
        allowed_members.append({
            "pk": int(r["ma_nut"]),
            "id": str(r["id_nut"]),
            "kind": str(r["loai_nut"]),
            "label": str(r["nhan"]),
            "qualified_name": str(r["ten_day_du"]),
            "file": str(rel_path) if rel_path is not None else None,
            "line_start": r["dong_bat_dau"],
            "line_end": r["dong_ket_thuc"],
            "community": f"com:{cid}",
        })

    # Tính bậc nội bộ + biên trên các tệp của cụm để tìm nút đại diện.
    file_degree: Counter[str] = Counter()
    incoming_boundary: list[dict[str, Any]] = []
    outgoing_boundary: list[dict[str, Any]] = []
    neighbor_comm_counts: Counter[int] = Counter()

    for src_f, dst_f, etype, cnt in snap.file_pairs:
        if keep_file is not None and (
            (src_f != EXTERNAL_FILE and not keep_file(src_f)) or (dst_f != EXTERNAL_FILE and not keep_file(dst_f))
        ):
            continue
        src_in = src_f in member_files
        dst_in = dst_f in member_files
        if src_in:
            file_degree[src_f] += cnt
        if dst_in:
            file_degree[dst_f] += cnt
        if include_boundary and (src_in != dst_in):
            if src_in:
                dst_cid = snap.comm_of.get(dst_f)
                if dst_cid is not None:
                    neighbor_comm_counts[dst_cid] += cnt
                outgoing_boundary.append({
                    "source_file": src_f,
                    "target_file": dst_f,
                    "target_community": f"com:{dst_cid}" if dst_cid is not None else None,
                    "target_community_label": snap.comm_name.get(dst_cid) if dst_cid is not None else None,
                    "type": etype,
                    "count": cnt,
                })
            else:
                src_cid = snap.comm_of.get(src_f)
                if src_cid is not None:
                    neighbor_comm_counts[src_cid] += cnt
                incoming_boundary.append({
                    "source_file": src_f,
                    "source_community": f"com:{src_cid}" if src_cid is not None else None,
                    "source_community_label": snap.comm_name.get(src_cid) if src_cid is not None else None,
                    "target_file": dst_f,
                    "type": etype,
                    "count": cnt,
                })

    capped = allowed_members[: max(1, limit)]
    nodes_out = [
        {k: v for k, v in m.items() if k != "pk"}
        for m in capped
    ]
    representatives = [
        {
            "file": f,
            "block_id": f"file:{f}",
            "degree": deg,
            "symbols": snap.symbols.get(f, 0),
        }
        for f, deg in sorted(file_degree.items(), key=lambda kv: (-kv[1], kv[0]))[:5]
    ]

    result: dict[str, Any] = {
        "community": {
            "id": f"com:{cid}",
            "label": label,
            "size": len(allowed_members),
            "cohesion": cohesion,
            "file_count": len(member_files),
        },
        "nodes": nodes_out,
        "representatives": representatives,
        "truncated": len(allowed_members) > len(nodes_out),
    }
    if include_boundary:
        incoming_boundary.sort(key=lambda e: (-e["count"], e["source_file"], e["target_file"]))
        outgoing_boundary.sort(key=lambda e: (-e["count"], e["source_file"], e["target_file"]))
        result["boundary"] = {
            "incoming": incoming_boundary,
            "outgoing": outgoing_boundary,
            "incoming_count": sum(e["count"] for e in incoming_boundary),
            "outgoing_count": sum(e["count"] for e in outgoing_boundary),
            "neighbor_communities": [
                {
                    "id": f"com:{ncid}",
                    "label": snap.comm_name.get(ncid, f"Cụm {ncid}"),
                    "edge_count": cnt,
                }
                for ncid, cnt in sorted(neighbor_comm_counts.items(), key=lambda kv: (-kv[1], kv[0]))
            ],
        }
    return result


def paginate_neighbors_result(
    hood: dict[str, Any],
    *,
    cursor: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    """Phân trang lát cắt láng giềng theo `cursor` để `get_neighbors(cursor=...)` báo phần bị ẩn (B03)."""
    nodes = list(hood.get("nodes") or [])
    edges = list(hood.get("edges") or [])
    page_size = max(1, int(limit))
    offset = 0
    if cursor is not None and str(cursor).strip():
        raw = str(cursor).strip()
        token = raw[4:] if raw.startswith("off:") else raw
        if not token.isdigit():
            raise ValueError(f"cursor không hợp lệ: {cursor}")
        offset = int(token)

    raw_total = hood.get("total")
    total = raw_total if isinstance(raw_total, int) and not isinstance(raw_total, bool) else len(nodes)
    sliced_nodes = nodes[offset: offset + page_size]
    kept_ids = {n.get("id") for n in sliced_nodes if isinstance(n, dict) and n.get("id")}
    # Giữ các cạnh mà ít nhất cả 2 đầu nằm trong lát cắt hiện tại.
    sliced_edges = [
        e for e in edges
        if isinstance(e, dict) and e.get("source") in kept_ids and e.get("target") in kept_ids
    ]
    next_offset = offset + len(sliced_nodes)
    has_more = next_offset < len(nodes)
    hidden_count = max(0, len(nodes) - next_offset) + max(0, total - len(nodes))
    return {
        **hood,
        "nodes": sliced_nodes,
        "edges": sliced_edges,
        "cursor": cursor,
        "next_cursor": f"off:{next_offset}" if has_more else None,
        "has_more": has_more,
        "hidden_count": hidden_count,
        "truncated": bool(hood.get("truncated")) or has_more,
        "total": total,
    }
