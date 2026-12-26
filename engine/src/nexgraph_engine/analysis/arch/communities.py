"""Phát hiện cộng đồng (Louvain) trên đồ thị cấp tệp và đọc/ghi siêu cạnh (`sieu_canh`) kèm vai trò."""
from __future__ import annotations

import posixpath
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from contextlib import suppress
from typing import Any

import networkx as nx

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore

MIN_FILES = 2
_SEED = 42  # cố định để cùng đầu vào luôn ra cùng phân hoạch


def file_graph(conn: sqlite3.Connection) -> nx.Graph:
    """Nút là rel_path của tệp sản xuất; trọng số cạnh = số cạnh IMPORTS + CALLS giữa hai tệp (hai chiều cộng lại)."""
    g = nx.Graph()
    rows = conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS a, td.duong_dan_tuong_doi AS b, count(*) AS w"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN ('IMPORTS', 'CALLS') AND ns.ma_tep <> nd.ma_tep"
        " AND ts.duong_dan_tuong_doi <> ? AND td.duong_dan_tuong_doi <> ?"
        " AND ts.duong_dan_tuong_doi NOT LIKE '%://%' AND td.duong_dan_tuong_doi NOT LIKE '%://%'"
        " AND coalesce(ts.la_kiem_thu, 0) = 0 AND coalesce(td.la_kiem_thu, 0) = 0"
        " GROUP BY a, b",
        (EXTERNAL_FILE, EXTERNAL_FILE),
    ).fetchall()
    for r in rows:
        prev = g.get_edge_data(r["a"], r["b"], default={"weight": 0})["weight"]
        g.add_edge(r["a"], r["b"], weight=prev + r["w"])
    return g


def _cohesion(files: set[str], g: nx.Graph) -> float:
    inside = outside = 0
    for a, b, w in g.edges(files, data="weight"):
        if a in files and b in files:
            inside += w
        else:
            outside += w
    total = inside + outside
    return inside / total if total else 0.0


def _name(files: list[str], g: nx.Graph, dir_counts: Counter[str]) -> str:
    dirs = {posixpath.dirname(f) for f in files}
    prefix = posixpath.commonpath(sorted(dirs)) if dirs else ""
    only_part_of_a_dir = len(dirs) == 1 and dir_counts[next(iter(dirs))] > len(files)
    if prefix and not only_part_of_a_dir and prefix not in dirs:
        under_prefix = sum(
            cnt for d, cnt in dir_counts.items() if d == prefix or d.startswith(prefix + "/")
        )
        if under_prefix > len(files):
            only_part_of_a_dir = True
    if prefix and not only_part_of_a_dir:
        return prefix.rsplit("/", 1)[-1]
    return "Cụm quanh " + posixpath.basename(max(files, key=lambda f: (g.degree(f, weight="weight"), f)))


def _ai_name(store: GraphStore, files: list[str]) -> str | None:
    """Tên do AI/người dùng đặt (`nhan_cum`) khi cụm vẫn đúng các tệp như lúc đặt tên (W9)."""
    from nexgraph_engine.core.ids import membership_signature
    row = store.conn.execute("SELECT ten FROM nhan_cum WHERE chu_ky_thanh_vien = ? ORDER BY nguon = 'nguoi_dung' DESC,"
                             " tao_luc DESC LIMIT 1", (membership_signature(files),)).fetchone()
    return row[0] if row else None


def detect_communities(store: GraphStore) -> int:
    store.clear_communities()
    g = file_graph(store.conn)
    if g.number_of_nodes() < MIN_FILES:
        return 0
    groups = [sorted(c) for c in nx.community.louvain_communities(g, weight="weight", seed=_SEED) if len(c) >= MIN_FILES]
    groups.sort(key=lambda c: c[0])
    dir_counts: Counter[str] = Counter(
        posixpath.dirname(r[0]) for r in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep"))
    used: Counter[str] = Counter()
    for files in groups:
        name = _ai_name(store, files) or _name(files, g, dir_counts)
        used[name] += 1
        if used[name] > 1:
            name = f"{name} {used[name]}"
        store.add_community(name, _cohesion(set(files), g), files)
    store.commit()
    return len(groups)


def _has_vai_tro_column(conn: sqlite3.Connection) -> bool:
    cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(sieu_canh_thanh_vien)")}
    return "vai_tro" in cols


def write_hyperedges_with_roles(
    conn: sqlite3.Connection,
    items: Iterable[dict[str, Any]],
) -> int:
    """Ghi/cập nhật siêu cạnh vào `sieu_canh` & `sieu_canh_thanh_vien` (kèm `vai_tro`, không làm phẳng)."""
    has_vai_tro = _has_vai_tro_column(conn)
    upserted = 0
    for item in items:
        hid = str(item.get("id") or "").strip()[:512]
        label = str(item.get("label") or "").strip()[:255]
        relation = str(item.get("relation") or "").strip()[:100]
        if not hid or not label or not relation:
            continue

        raw_members = item.get("members")
        roles_map: dict[str, str | None] = {}
        node_ids: list[str] = []
        if isinstance(raw_members, list) and raw_members:
            for m in raw_members:
                if not isinstance(m, dict):
                    continue
                nid = str(m.get("node_id") or "").strip()
                if not nid:
                    continue
                role_raw = m.get("vai_tro")
                role = (str(role_raw).strip()[:64] or None) if role_raw is not None else None
                if nid not in roles_map:
                    node_ids.append(nid)
                roles_map[nid] = role
        else:
            raw_roles = item.get("member_roles") or {}
            for nid_raw in item.get("nodes") or ():
                nid = str(nid_raw).strip()
                if not nid or nid in roles_map:
                    continue
                node_ids.append(nid)
                role_raw = raw_roles.get(nid) if isinstance(raw_roles, dict) else None
                roles_map[nid] = (str(role_raw).strip()[:64] or None) if role_raw is not None else None

        member_rows: list[tuple[int, str | None]] = []
        seen_pks: set[int] = set()
        for nid in node_ids:
            row = conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (nid,)).fetchone()
            if row is None:
                continue
            pk = int(row[0])
            if pk not in seen_pks:
                seen_pks.add(pk)
                member_rows.append((pk, roles_map.get(nid)))
        if not member_rows:
            continue

        file_pk: int | None = None
        raw_file = item.get("file")
        if isinstance(raw_file, str) and raw_file.strip():
            with suppress(sqlite3.Error):
                frow = conn.execute(
                    "SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?",
                    (raw_file.strip(),),
                ).fetchone()
                if frow is not None:
                    file_pk = int(frow[0])

        confidence = str(item.get("confidence") or "INFERRED").upper()
        if confidence not in ("EXTRACTED", "INFERRED", "AMBIGUOUS"):
            confidence = "INFERRED"
        raw_score = item.get("confidence_score")
        score = max(0.0, min(1.0, float(raw_score) if raw_score is not None else 0.7))
        origin = str(item.get("origin") or item.get("nguon") or "llm").lower()
        if origin not in ("ast", "resolver", "llm"):
            origin = "llm"
        rationale_raw = item.get("rationale")
        rationale = (str(rationale_raw).strip()[:2000] or None) if rationale_raw is not None else None

        conn.execute(
            "INSERT INTO sieu_canh (id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay,"
            " nguon_goc, giai_thich, ma_tep) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (id_sieu_canh) DO UPDATE SET"
            " nhan = excluded.nhan, loai_quan_he = excluded.loai_quan_he,"
            " muc_tin_cay = excluded.muc_tin_cay, diem_tin_cay = excluded.diem_tin_cay,"
            " nguon_goc = excluded.nguon_goc, giai_thich = excluded.giai_thich,"
            " ma_tep = excluded.ma_tep",
            (hid, label, relation, confidence, score, origin, rationale, file_pk),
        )
        sc_row = conn.execute("SELECT ma_sieu_canh FROM sieu_canh WHERE id_sieu_canh = ?", (hid,)).fetchone()
        assert sc_row is not None
        sc_pk = int(sc_row[0])

        # Chèn thành viên mới trước khi xóa thành viên thừa để không kích hoạt RB39 xóa hàng cha.
        for order, (pk, role) in enumerate(member_rows):
            if has_vai_tro:
                conn.execute(
                    "INSERT INTO sieu_canh_thanh_vien (ma_sieu_canh, ma_nut, thu_tu, vai_tro) VALUES (?, ?, ?, ?)"
                    " ON CONFLICT (ma_sieu_canh, ma_nut) DO UPDATE SET"
                    " thu_tu = excluded.thu_tu, vai_tro = excluded.vai_tro",
                    (sc_pk, pk, order, role),
                )
            else:
                conn.execute(
                    "INSERT INTO sieu_canh_thanh_vien (ma_sieu_canh, ma_nut, thu_tu) VALUES (?, ?, ?)"
                    " ON CONFLICT (ma_sieu_canh, ma_nut) DO UPDATE SET thu_tu = excluded.thu_tu",
                    (sc_pk, pk, order),
                )

        kept_pks = [pk for pk, _ in member_rows]
        marks = ",".join("?" for _ in kept_pks)
        conn.execute(
            f"DELETE FROM sieu_canh_thanh_vien WHERE ma_sieu_canh = ? AND ma_nut NOT IN ({marks})",
            [sc_pk, *kept_pks],
        )
        upserted += 1
    return upserted


def _resolve_keep_fn(
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> Callable[[str], bool] | None:
    if source is not None and keep_file is not None:
        return lambda rel: source.allows(rel) and keep_file(rel)
    if source is not None:
        return source.allows
    return keep_file


def _resolve_hyperedge_filter_pks(
    conn: sqlite3.Connection,
    *,
    node_ids: Iterable[str] | None,
    community_id: int | str | None,
) -> tuple[bool, set[int] | None]:
    """Trả `(valid_filter, filter_pks)`; `(False, None)` khi bộ lọc chắc chắn rỗng."""
    filter_pks: set[int] | None = None
    if community_id is not None:
        raw_cid = str(community_id).strip()
        cand = raw_cid[4:] if raw_cid.startswith("com:") else raw_cid
        if not cand.isdigit():
            return False, None
        filter_pks = {int(r[0]) for r in conn.execute("SELECT ma_nut FROM nut WHERE ma_khoi = ?", (int(cand),))}
    if node_ids is not None:
        id_list = [str(nid) for nid in node_ids if nid]
        matched_pks: set[int] = set()
        for start in range(0, len(id_list), 400):
            chunk = id_list[start : start + 400]
            marks = ",".join("?" * len(chunk))
            for (pk,) in conn.execute(f"SELECT ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
                matched_pks.add(int(pk))
        filter_pks = matched_pks if filter_pks is None else (filter_pks & matched_pks)
    if filter_pks is not None and not filter_pks:
        return False, None
    return True, filter_pks


def _fetch_hyperedge_rows(
    conn: sqlite3.Connection,
    filter_pks: set[int] | None,
) -> list[sqlite3.Row]:
    if filter_pks is None:
        return conn.execute(
            "SELECT sc.*, t.duong_dan_tuong_doi AS file FROM sieu_canh sc"
            " LEFT JOIN tep t ON t.ma_tep = sc.ma_tep"
            " ORDER BY sc.id_sieu_canh, sc.ma_sieu_canh"
        ).fetchall()
    sc_pks: set[int] = set()
    pk_list = sorted(filter_pks)
    for start in range(0, len(pk_list), 400):
        chunk = pk_list[start : start + 400]
        marks = ",".join("?" * len(chunk))
        for (sc_pk,) in conn.execute(
            f"SELECT DISTINCT ma_sieu_canh FROM sieu_canh_thanh_vien WHERE ma_nut IN ({marks})",
            chunk,
        ):
            sc_pks.add(int(sc_pk))
    if not sc_pks:
        return []
    sc_rows: list[sqlite3.Row] = []
    sc_list = sorted(sc_pks)
    for start in range(0, len(sc_list), 400):
        chunk = sc_list[start : start + 400]
        marks = ",".join("?" * len(chunk))
        sc_rows.extend(
            conn.execute(
                "SELECT sc.*, t.duong_dan_tuong_doi AS file FROM sieu_canh sc"
                " LEFT JOIN tep t ON t.ma_tep = sc.ma_tep"
                f" WHERE sc.ma_sieu_canh IN ({marks})",
                chunk,
            ).fetchall()
        )
    sc_rows.sort(key=lambda r: (str(r["id_sieu_canh"]), int(r["ma_sieu_canh"])))
    return sc_rows


def _fetch_hyperedge_members(
    conn: sqlite3.Connection,
    sc_ids: list[int],
    *,
    has_vai_tro: bool,
) -> dict[int, list[dict[str, Any]]]:
    vai_tro_select = "v.vai_tro" if has_vai_tro else "NULL AS vai_tro"
    members_by_sc: dict[int, list[dict[str, Any]]] = {sc_id: [] for sc_id in sc_ids}
    for start in range(0, len(sc_ids), 400):
        chunk = sc_ids[start : start + 400]
        marks = ",".join("?" * len(chunk))
        for m in conn.execute(
            f"SELECT v.ma_sieu_canh, {vai_tro_select},"
            " n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, t.duong_dan_tuong_doi AS rel_path"
            " FROM sieu_canh_thanh_vien v"
            " JOIN nut n ON n.ma_nut = v.ma_nut"
            " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE v.ma_sieu_canh IN ({marks})"
            " ORDER BY v.ma_sieu_canh, v.thu_tu, v.ma_nut",
            chunk,
        ):
            rel_m = str(m["rel_path"]) if m["rel_path"] is not None else None
            members_by_sc[int(m["ma_sieu_canh"])].append({
                "node_id": str(m["id_nut"]),
                "label": str(m["nhan"]),
                "kind": str(m["loai_nut"]),
                "file": rel_m,
                "line": int(m["dong_bat_dau"]) if m["dong_bat_dau"] is not None else None,
                "vai_tro": str(m["vai_tro"]) if m["vai_tro"] is not None else None,
            })
    return members_by_sc


def _hyperedge_allowed(
    he_file: str | None,
    raw_members: list[dict[str, Any]],
    keep: Callable[[str], bool] | None,
) -> bool:
    if keep is None:
        return True
    if he_file and he_file != EXTERNAL_FILE and not keep(he_file):
        return False
    return not any(
        m["file"] and m["file"] != EXTERNAL_FILE and not keep(str(m["file"]))
        for m in raw_members
    )


def read_hyperedges_with_roles(
    conn: sqlite3.Connection,
    *,
    node_ids: Iterable[str] | None = None,
    community_id: int | str | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Đọc siêu cạnh từ `sieu_canh` & `sieu_canh_thanh_vien` (kèm `vai_tro`, `nguon`, `shared_with_hyperedges`).

    Giữ nguyên cấu trúc siêu cạnh nhiều thành viên, tuyệt đối không làm phẳng thành cạnh nhị phân,
    và lọc sạch qua `SourcePolicy`/`keep_file` trước khi trả kết quả.
    """
    keep = _resolve_keep_fn(source, keep_file)
    sanitize = source is not None

    valid_filter, filter_pks = _resolve_hyperedge_filter_pks(
        conn, node_ids=node_ids, community_id=community_id,
    )
    if not valid_filter:
        return {"total_before_filter": 0, "total_after_filter": 0, "hyperedges": []}

    sc_rows = _fetch_hyperedge_rows(conn, filter_pks)
    if not sc_rows:
        return {"total_before_filter": 0, "total_after_filter": 0, "hyperedges": []}

    members_by_sc = _fetch_hyperedge_members(
        conn,
        [int(r["ma_sieu_canh"]) for r in sc_rows],
        has_vai_tro=_has_vai_tro_column(conn),
    )

    total_before_filter = 0
    allowed_entries: list[dict[str, Any]] = []
    node_to_hes: dict[str, list[str]] = defaultdict(list)

    for r in sc_rows:
        raw_members = members_by_sc.get(int(r["ma_sieu_canh"])) or []
        if not raw_members:
            continue
        total_before_filter += 1
        he_file = str(r["file"]) if r["file"] is not None else None
        if not _hyperedge_allowed(he_file, raw_members, keep):
            continue

        hid = str(r["id_sieu_canh"])
        origin = str(r["nguon_goc"])
        conf = str(r["muc_tin_cay"])
        label = escape_display_identifier(str(r["nhan"])) if sanitize else str(r["nhan"])
        rationale = (
            escape_display_identifier(str(r["giai_thich"]))
            if sanitize and r["giai_thich"] is not None
            else r["giai_thich"]
        )
        cleaned_members: list[dict[str, Any]] = []
        member_node_ids: list[str] = []
        for m in raw_members:
            nid = str(m["node_id"])
            member_node_ids.append(nid)
            node_to_hes[nid].append(hid)
            cleaned_members.append({
                "node_id": nid,
                "label": escape_display_identifier(m["label"]) if sanitize else m["label"],
                "kind": m["kind"],
                "file": (
                    escape_display_identifier(m["file"])
                    if sanitize and isinstance(m["file"], str)
                    else m["file"]
                ),
                "line": m["line"],
                "vai_tro": m["vai_tro"],
            })

        allowed_entries.append({
            "id": hid,
            "label": label,
            "relation": str(r["loai_quan_he"]),
            "nodes": member_node_ids,
            "confidence": conf,
            "confidence_score": float(r["diem_tin_cay"]),
            "origin": origin,
            "nguon": origin,
            "inferred": origin == "llm" or conf != "EXTRACTED",
            "rationale": rationale,
            "file": escape_display_identifier(he_file) if sanitize and he_file else he_file,
            "members": cleaned_members,
        })

    for entry in allowed_entries:
        hid = entry["id"]
        entry["shared_with_hyperedges"] = sorted({
            other_id
            for nid in entry["nodes"]
            for other_id in node_to_hes.get(nid, ())
            if other_id != hid
        })

    return {
        "total_before_filter": total_before_filter,
        "total_after_filter": len(allowed_entries),
        "hyperedges": allowed_entries,
    }


def hyperedges_for_community(
    conn: sqlite3.Connection,
    community_id: int | str,
    *,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Đọc siêu cạnh liên quan tới một cộng đồng (`get_community(sections='hyperedges')`, B11)."""
    return read_hyperedges_with_roles(
        conn,
        community_id=community_id,
        source=source,
        keep_file=keep_file,
    )
