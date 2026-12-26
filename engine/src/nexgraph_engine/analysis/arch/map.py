"""Bản đồ toàn cảnh (F12): gộp đồ thị tệp thành tối đa `detail` nút (thư mục và tệp).

Mở dần thư mục lớn nhất cho tới khi hết chỗ; cạnh là tổng IMPORTS/CALLS thật giữa các tệp thuộc hai nút khác nhau.
Id nút dùng dạng id khối của thẻ Kiến trúc (`dir:<path>`, `file:<path>`) nên route bằng chứng sẵn có dùng lại được.
"""
from __future__ import annotations

import contextlib
import hashlib
import heapq
import json
import posixpath
import re
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.builder import (
    UnknownBlock,
    compute_edge_set_hash,
    get_snapshot_cache,
)
from nexgraph_engine.analysis.arch.communities import read_hyperedges_with_roles
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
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


def _strip_dot_slash(raw: str) -> str | None:
    """Bỏ tiền tố `./` lặp lại một cách an toàn mà không cắt dấu chấm đầu tên tệp ẩn (`.env`, `.github/...`) hoặc `../`."""
    cleaned = str(raw).strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("/") or ".." in cleaned.split("/"):
        return None
    return cleaned


def _project_hyperedge_node_id(raw_nid: str, projection: str) -> str:
    """Chiếu `id_nut` dạng symbol (`src/a.ts::fn#function` / `src/a.ts#file`) sang ID nút Bản đồ (`file:` / `dir:`)."""
    if raw_nid.startswith(("file:", "dir:", "com:")):
        return raw_nid
    rel = raw_nid.split("::", 1)[0].split("#", 1)[0]
    if not rel or "://" in rel:
        return raw_nid
    if projection == "module":
        parent = posixpath.dirname(rel)
        return f"dir:{parent}" if parent else f"file:{rel}"
    if projection == "file":
        return f"file:{rel}"
    return raw_nid


def build_hyperedge_layer(
    conn: sqlite3.Connection,
    *,
    projection: str = "file",
    community_id: int | str | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Dựng lớp phủ siêu cạnh `HyperedgeLayerData` (B11): giữ cấu trúc gốc, vai trò, nguồn & vùng bao."""
    raw = read_hyperedges_with_roles(
        conn,
        community_id=community_id,
        source=source,
        keep_file=keep_file,
    )
    hyperedges = raw["hyperedges"]
    hulls: list[dict[str, Any]] = []
    for he in hyperedges:
        raw_nodes = list(he["nodes"])
        projected = list(dict.fromkeys(_project_hyperedge_node_id(nid, projection) for nid in raw_nodes))
        hulls.append({
            "hyperedge_id": he["id"],
            "label": he["label"],
            "node_ids": raw_nodes,
            "projected_node_ids": projected,
            "render_mode": "hull" if len(projected) >= 3 else "table",
        })
    return {
        "projection": projection,
        "total_before_filter": raw["total_before_filter"],
        "total_after_filter": raw["total_after_filter"],
        "hyperedges": hyperedges,
        "hulls": hulls,
    }


def build_map(
    conn: sqlite3.Connection,
    parent: str | None = None,
    detail: int = 400,
    *,
    keep_file: Callable[[str], bool] | None = None,
    include_hyperedges: bool = False,
) -> dict:
    kind, _, base = (parent or "").partition(":")
    if parent and kind != "dir":
        raise UnknownBlock(parent)
    snap = get_snapshot_cache(conn)
    all_files = [
        f
        for f in snap.files
        if (f == EXTERNAL_FILE or "://" not in f)
        and (keep_file is None or f == EXTERNAL_FILE or keep_file(f))
    ]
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
    out = {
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
    if include_hyperedges:
        out["hyperedges"] = build_hyperedge_layer(conn, projection="file", keep_file=keep_file)
    return out


def build_community_view(
    conn: sqlite3.Connection,
    community_id: int | str,
    *,
    limit: int = 200,
    include_boundary: bool = False,
    include_hyperedges: bool = False,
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
    if include_hyperedges:
        result["hyperedges"] = build_hyperedge_layer(
            conn,
            projection="community",
            community_id=cid,
            keep_file=keep_file,
        )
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


_ADR_DOC_RE = re.compile(r"(?:^|/)(?:adr|decision|arch|design|readme)[-_a-z0-9]*\.", re.IGNORECASE)
_EXPORT_KINDS = frozenset({
    "class", "function", "method", "route", "screen", "widget", "table", "enum", "mixin", "extension"
})


def _slugify_community(label: str, cid: int) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (label or "").lower()).strip("-")
    return f"{slug}-com-{cid}" if slug else f"com-{cid}"


def _detect_changed_files_from_disk(
    conn: sqlite3.Connection,
    root: Path,
    candidate_files: set[str],
) -> set[str]:
    if not candidate_files:
        return set()
    sorted_files = sorted(candidate_files)
    expected: dict[str, str] = {}
    for start in range(0, len(sorted_files), 400):
        chunk = sorted_files[start:start + 400]
        marks = ",".join("?" * len(chunk))
        for rel, sha in conn.execute(
            f"SELECT duong_dan_tuong_doi, ma_bam FROM tep WHERE duong_dan_tuong_doi IN ({marks})",
            chunk,
        ):
            expected[str(rel)] = str(sha)

    changed: set[str] = set()
    for rel in sorted_files:
        sha = expected.get(rel)
        if not sha:
            continue
        try:
            _, data = read_contained_bytes(Path(root), rel, max_bytes=2 * 1024 * 1024)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            changed.add(rel)
            continue
        if hashlib.sha256(data).hexdigest() != sha:
            changed.add(rel)
    return changed


def _collect_community_adrs(
    conn: sqlite3.Connection,
    allowed_nodes: list[dict[str, Any]],
    allowed_node_ids: set[str],
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], set[str]]:
    adrs: list[dict[str, Any]] = []
    adr_files: set[str] = set()
    try:
        ky_uc_rows = conn.execute(
            "SELECT id, loai, noi_dung, node_ids_json, tao_luc, nguon, trang_thai"
            " FROM ky_uc WHERE loai IN ('decision', 'lesson', 'incident')"
            " AND trang_thai <> 'het_hieu_luc' ORDER BY tao_luc DESC, id DESC LIMIT 100"
        ).fetchall()
    except sqlite3.OperationalError:
        ky_uc_rows = []

    node_file_lookup: dict[str, str | None] = {}
    if ky_uc_rows:
        all_ref_ids: set[str] = set()
        for kr in ky_uc_rows:
            with contextlib.suppress(ValueError):
                all_ref_ids.update(str(x) for x in json.loads(kr["node_ids_json"] or "[]"))
        if all_ref_ids:
            ref_list = sorted(all_ref_ids)
            for start in range(0, len(ref_list), 400):
                chunk = ref_list[start:start + 400]
                marks = ",".join("?" * len(chunk))
                for nid, rel in conn.execute(
                    f"SELECT n.id_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                    f" WHERE n.id_nut IN ({marks})",
                    chunk,
                ):
                    node_file_lookup[str(nid)] = str(rel) if rel else None

    for kr in ky_uc_rows:
        try:
            ref_ids = [str(x) for x in json.loads(kr["node_ids_json"] or "[]")]
        except ValueError:
            ref_ids = []
        if not any(nid in allowed_node_ids for nid in ref_ids):
            continue
        if keep_file is not None and any(
            (rf := node_file_lookup.get(nid)) is not None and rf != EXTERNAL_FILE and not keep_file(rf)
            for nid in ref_ids
        ):
            continue
        adrs.append({
            "id": f"ky_uc:{kr['id']}",
            "kind": str(kr["loai"]),
            "title": str(kr["noi_dung"]).splitlines()[0][:140],
            "content": str(kr["noi_dung"]),
            "source": str(kr["nguon"]),
            "status": str(kr["trang_thai"]),
            "node_ids": [nid for nid in ref_ids if nid in allowed_node_ids],
            "file": next((node_file_lookup.get(nid) for nid in ref_ids if node_file_lookup.get(nid)), None),
        })

    for m in allowed_nodes:
        if m["kind"] == "document" and m["file"] and _ADR_DOC_RE.search(m["file"]):
            adr_files.add(m["file"])
            adrs.append({
                "id": m["id"],
                "kind": "document",
                "title": m["label"],
                "content": m["doc"] or m["file"],
                "source": "doc",
                "status": "hieu_luc",
                "node_ids": [m["id"]],
                "file": m["file"],
            })
    return adrs, adr_files


def _collect_community_blind_spots(
    conn: sqlite3.Connection,
    allowed_nodes: list[dict[str, Any]],
    allowed_pks: set[int],
    parse_errors_by_file: dict[str, list[dict[str, Any]]],
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    blind_spots: list[dict[str, Any]] = []
    for f in sorted(parse_errors_by_file):
        blind_spots.extend(parse_errors_by_file[f])

    if not allowed_pks:
        return blind_spots

    pk_list = sorted(allowed_pks)
    for start in range(0, len(pk_list), 400):
        chunk = pk_list[start:start + 400]
        marks = ",".join("?" * len(chunk))
        for ref_name, ref_type, dong, rel in conn.execute(
            f"SELECT r.ten_tham_chieu, r.loai_tham_chieu, r.dong, t.duong_dan_tuong_doi"
            f" FROM tham_chieu_chua_phan_giai r"
            f" JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
            f" LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE r.ma_nut_nguon IN ({marks}) AND r.trang_thai = 'that_bai'"
            f" ORDER BY t.duong_dan_tuong_doi, r.dong, r.ma_tc LIMIT 25",
            chunk,
        ):
            if rel and keep_file is not None and not keep_file(str(rel)):
                continue
            blind_spots.append({
                "kind": "unresolved_ref",
                "file": str(rel) if rel else None,
                "line": int(dong),
                "ref_name": str(ref_name),
                "ref_type": str(ref_type),
            })

    tested_pks: set[int] = set()
    for start in range(0, len(pk_list), 400):
        chunk = pk_list[start:start + 400]
        marks = ",".join("?" * len(chunk))
        for (npk,) in conn.execute(
            f"SELECT DISTINCT ma_nut_nguon FROM canh WHERE ma_nut_nguon IN ({marks}) AND loai_canh = 'TESTED_BY'",
            chunk,
        ):
            tested_pks.add(int(npk))
    for m in allowed_nodes:
        if len(blind_spots) >= 40:
            break
        if not m["is_test"] and m["kind"] in ("function", "method", "class") and m["pk"] not in tested_pks:
            blind_spots.append({
                "kind": "untested_symbol",
                "node_id": m["id"],
                "label": m["label"],
                "file": m["file"],
                "line": m["line_start"] or 1,
            })
    return blind_spots


def _collect_community_links(
    boundary: dict[str, Any],
    member_files: set[str],
    adr_files: set[str],
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    out_by_comm: dict[str, dict[str, Any]] = {}
    dep_files: set[str] = set(member_files) | adr_files
    for edge in boundary.get("outgoing") or []:
        tfile = edge.get("target_file")
        if tfile and tfile != EXTERNAL_FILE and (keep_file is None or keep_file(str(tfile))):
            dep_files.add(str(tfile))
        tcid = edge.get("target_community")
        if not tcid:
            continue
        tlabel = str(edge.get("target_community_label") or tcid)
        tcid_num = int(str(tcid).removeprefix("com:")) if str(tcid).removeprefix("com:").isdigit() else 0
        bucket = out_by_comm.setdefault(str(tcid), {
            "target_id": str(tcid),
            "target_label": tlabel,
            "target_slug": _slugify_community(tlabel, tcid_num),
            "edge_count": 0,
            "files": set(),
            "wikilink": f"[[{tcid}|{tlabel}]]",
        })
        bucket["edge_count"] += int(edge.get("count") or 1)
        if tfile:
            bucket["files"].add(str(tfile))

    in_by_comm: dict[str, dict[str, Any]] = {}
    for edge in boundary.get("incoming") or []:
        scid = edge.get("source_community")
        if not scid:
            continue
        slabel = str(edge.get("source_community_label") or scid)
        scid_num = int(str(scid).removeprefix("com:")) if str(scid).removeprefix("com:").isdigit() else 0
        bucket = in_by_comm.setdefault(str(scid), {
            "source_id": str(scid),
            "source_label": slabel,
            "source_slug": _slugify_community(slabel, scid_num),
            "edge_count": 0,
            "files": set(),
            "wikilink": f"[[{scid}|{slabel}]]",
        })
        bucket["edge_count"] += int(edge.get("count") or 1)
        if edge.get("source_file"):
            bucket["files"].add(str(edge["source_file"]))

    wikilinks = sorted(
        ({**v, "files": sorted(v["files"])} for v in out_by_comm.values()),
        key=lambda item: (-item["edge_count"], item["target_id"]),
    )
    backlinks = sorted(
        ({**v, "files": sorted(v["files"])} for v in in_by_comm.values()),
        key=lambda item: (-item["edge_count"], item["source_id"]),
    )
    return wikilinks, backlinks, sorted(dep_files)


def build_community_guide(
    conn: sqlite3.Connection,
    community_id: int | str,
    *,
    root: Path | None = None,
    limit: int = 200,
    keep_file: Callable[[str], bool] | None = None,
    changed_files: set[str] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Dựng trang hướng dẫn / wiki cục bộ cho một cụm cộng đồng hoàn toàn offline (`get_community(sections='guide')`, H03)."""
    cv = build_community_view(
        conn,
        community_id,
        limit=limit,
        include_boundary=True,
        keep_file=keep_file,
    )
    en = lang == "en"
    comm = cv["community"]
    cid_str = str(comm["id"])
    cid = int(cid_str[4:]) if cid_str.startswith("com:") else int(cid_str)
    label = str(comm["label"])
    slug = _slugify_community(label, cid)

    comm_row = conn.execute(
        "SELECT mo_ta, nguon_mo_ta FROM khoi_kien_truc WHERE ma_khoi = ?",
        (cid,),
    ).fetchone()
    stored_desc = str(comm_row[0]).strip() if comm_row and comm_row[0] else ""

    member_rows = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
        " n.la_kiem_thu, n.chu_ky, n.tai_lieu, t.duong_dan_tuong_doi AS rel_path"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi = ? ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
        (cid,),
    ).fetchall()

    allowed_nodes: list[dict[str, Any]] = []
    allowed_pks: set[int] = set()
    allowed_node_ids: set[str] = set()
    member_files: set[str] = set()
    for r in member_rows:
        rel = r["rel_path"]
        if rel is not None and rel != EXTERNAL_FILE and keep_file is not None and not keep_file(str(rel)):
            continue
        rel_str = str(rel) if rel and rel != EXTERNAL_FILE else None
        if rel_str:
            member_files.add(rel_str)
        pk = int(r["ma_nut"])
        nid = str(r["id_nut"])
        allowed_pks.add(pk)
        allowed_node_ids.add(nid)
        allowed_nodes.append({
            "pk": pk,
            "id": nid,
            "kind": str(r["loai_nut"]),
            "label": str(r["nhan"]),
            "qualified_name": str(r["ten_day_du"]),
            "file": rel_str,
            "line_start": r["dong_bat_dau"],
            "line_end": r["dong_ket_thuc"],
            "is_test": bool(r["la_kiem_thu"]),
            "signature": r["chu_ky"],
            "doc": str(r["tai_lieu"]).strip() if r["tai_lieu"] else None,
        })

    parse_errors_by_file: dict[str, list[dict[str, Any]]] = defaultdict(list)
    if member_files:
        sorted_mf = sorted(member_files)
        for start in range(0, len(sorted_mf), 400):
            chunk = sorted_mf[start:start + 400]
            marks = ",".join("?" * len(chunk))
            for rel, err_kind, detail in conn.execute(
                f"SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet"
                f" FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
                f" WHERE t.duong_dan_tuong_doi IN ({marks}) ORDER BY l.ma_loi",
                chunk,
            ):
                parse_errors_by_file[str(rel)].append({
                    "kind": "parse_error",
                    "file": str(rel),
                    "error_kind": str(err_kind),
                    "detail": str(detail or ""),
                })

    rep_degree = {str(r["file"]): int(r["degree"]) for r in cv.get("representatives") or []}
    snap = get_snapshot_cache(conn)
    files_out = [
        {
            "path": f,
            "symbols": int(snap.symbols.get(f, 0)),
            "degree": rep_degree.get(f, 0),
            "has_parse_error": f in parse_errors_by_file,
        }
        for f in sorted(member_files)
    ]

    exports = [
        {
            "id": m["id"],
            "label": m["label"],
            "kind": m["kind"],
            "file": m["file"],
            "line_start": m["line_start"] or 1,
            "line_end": m["line_end"] or (m["line_start"] or 1),
            "signature": m["signature"],
        }
        for m in allowed_nodes
        if not m["is_test"]
        and m["file"]
        and m["kind"] in _EXPORT_KINDS
        and not (m["label"].startswith("_") and m["kind"] != "route")
    ][:60]

    adrs, adr_files = _collect_community_adrs(conn, allowed_nodes, allowed_node_ids, keep_file)
    blind_spots = _collect_community_blind_spots(conn, allowed_nodes, allowed_pks, parse_errors_by_file, keep_file)
    boundary = cv.get("boundary") or {
        "incoming": [], "outgoing": [], "incoming_count": 0, "outgoing_count": 0, "neighbor_communities": []
    }
    wikilinks, backlinks, depends_on_files = _collect_community_links(boundary, member_files, adr_files, keep_file)

    normalized_changed: set[str] = set()
    if changed_files is not None:
        for p in changed_files:
            if not p:
                continue
            norm = _strip_dot_slash(str(p))
            if norm is not None and (keep_file is None or keep_file(norm)):
                normalized_changed.add(norm)
    elif root is not None:
        normalized_changed = _detect_changed_files_from_disk(conn, root, set(depends_on_files))

    stale_files = sorted(f for f in depends_on_files if f in normalized_changed)
    is_stale = len(stale_files) > 0

    top_files_str = ", ".join(str(f["path"]) for f in files_out[:3]) or (label if en else "chưa có tệp")
    if stored_desc:
        synopsis = stored_desc
    elif en:
        synopsis = (
            f"Community `{label}` spans {len(files_out)} file(s), {len(exports)} public export(s), "
            f"{len(wikilinks)} outgoing community link(s), and {len(backlinks)} backlink(s). "
            f"Key files: {top_files_str}."
        )
    else:
        synopsis = (
            f"Cụm `{label}` gồm {len(files_out)} tệp, {len(exports)} export công khai, "
            f"{len(wikilinks)} liên kết đi và {len(backlinks)} backlink. "
            f"Tệp trung tâm: {top_files_str}."
        )

    goal_views = {
        "learn": {
            "title": "Reading order" if en else "Thứ tự đọc để nắm phân hệ",
            "steps": [e["id"] for e in exports[:5]] or [f["path"] for f in files_out[:5]],
        },
        "debug": {
            "title": "Hotspots & blind spots" if en else "Điểm mù và luồng gọi ra biên",
            "steps": [b.get("file") or b.get("node_id") for b in blind_spots[:5] if b.get("file") or b.get("node_id")],
        },
        "modify": {
            "title": "Impact & backlink callers" if en else "Phụ thuộc ngược trước khi sửa",
            "steps": [bl["source_id"] for bl in backlinks[:5]],
        },
    }

    return {
        "community": {**comm, "slug": slug},
        "offline": True,
        "synopsis": synopsis,
        "files": files_out,
        "exports": exports,
        "dependencies": {
            "incoming": boundary.get("incoming") or [],
            "outgoing": boundary.get("outgoing") or [],
            "neighbor_communities": boundary.get("neighbor_communities") or [],
            "incoming_count": int(boundary.get("incoming_count") or 0),
            "outgoing_count": int(boundary.get("outgoing_count") or 0),
        },
        "adrs": adrs,
        "blind_spots": blind_spots,
        "wikilinks": wikilinks,
        "backlinks": backlinks,
        "depends_on_files": depends_on_files,
        "stale": is_stale,
        "stale_files": stale_files,
        "goal_views": goal_views,
        "representatives": cv.get("representatives") or [],
        "nodes": cv.get("nodes") or [],
        "truncated": bool(cv.get("truncated")),
    }
