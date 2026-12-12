"""Truy vấn các luồng thực thi (F11)."""
from __future__ import annotations

import sqlite3
from typing import Any

from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.analysis.flows.build import load_adjacency, trace
from nexgraph_engine.storage.store.json_v1 import node_json
from nexgraph_engine.storage.store.graph_store import GraphStore

VALID_KINDS = {"main", "route", "cli", "event", "root"}


def _owners_by_pk(conn: sqlite3.Connection, pks: list[int]) -> dict[int, str]:
    """Tên lớp/widget/màn hình chứa từng nút (nếu có) để phân biệt các phương thức trùng tên như `.signIn()`."""
    unique = sorted(set(pks))
    if not unique:
        return {}
    marks = ",".join("?" * len(unique))
    rows = conn.execute(
        f"SELECT c.ma_nut_dich, p.nhan FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh IN ('CONTAINS', 'DEFINES')"
        f" AND p.loai_nut IN ('class', 'widget', 'screen') ORDER BY c.ma_canh",
        unique,
    ).fetchall()
    owners: dict[int, str] = {}
    for target_pk, owner_label in rows:
        if owner_label:
            owners.setdefault(target_pk, str(owner_label))
    return owners


def _display_label(label: str, owner: str | None) -> str:
    if not owner or label.startswith(owner + "."):
        return label
    if label.startswith("."):
        return f"{owner}{label}"
    return label


def _flow_summary(store: GraphStore, row: sqlite3.Row) -> dict[str, Any]:
    entry_node = store.nodes_by_pk([row["ma_nut_vao"]])[0]
    return {
        "id": row["ma_luong"],
        "name": row["ten"],
        "kind": row["loai_vao"],
        "detail": row["mo_ta_vao"],
        "entry": node_json(entry_node),
        "steps": row["so_buoc"],
        "files": row["so_tep"],
        "depth": row["do_sau"],
        "criticality": row["diem"],
        "truncated": bool(row["bi_cat"]),
    }


def list_flows_json(
    store: GraphStore,
    q: str | None = None,
    kind: str | None = None,
    node: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    """Danh sách các luồng theo bộ lọc và phân trang."""
    if kind is not None and kind not in VALID_KINDS:
        raise ApiError(400, "bad_param", f"Loại điểm vào không hợp lệ: {kind}")

    where_clauses: list[str] = []
    params: list[Any] = []

    if node is not None:
        try:
            node_pk = store.pk_of(node)
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
        where_clauses.append(
            "EXISTS (SELECT 1 FROM buoc_luong b WHERE b.ma_luong = l.ma_luong AND b.ma_nut = ?)"
        )
        params.append(node_pk)

    if kind is not None:
        where_clauses.append("l.loai_vao = ?")
        params.append(kind)

    order_by = "l.diem DESC, l.ten ASC, l.ma_luong ASC"

    if q:
        like_pat = f"%{q.strip().lower()}%"
        where_clauses.append(
            """(
                lower(l.ten) LIKE ?
                OR lower(ifnull(l.mo_ta_vao, '')) LIKE ?
                OR EXISTS (
                    SELECT 1 FROM buoc_luong b
                    JOIN nut n ON n.ma_nut = b.ma_nut
                    WHERE b.ma_luong = l.ma_luong AND lower(n.nhan) LIKE ?
                )
            )"""
        )
        params.extend([like_pat, like_pat, like_pat])
        order_by = f"""
            CASE WHEN lower(l.ten) LIKE ? OR lower(ifnull(l.mo_ta_vao, '')) LIKE ? THEN 0 ELSE 1 END,
            {order_by}
        """

    where_str = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

    # Tổng số luồng khớp
    count_sql = f"SELECT count(*) FROM luong l {where_str}"
    total = store.conn.execute(count_sql, params).fetchone()[0]

    # Danh sách luồng trang hiện tại
    # WHERE dùng `params` (đã gồm 3 like_pat khi có q), rồi ORDER BY CASE WHEN LIKE ? LIKE ?, rồi LIMIT/OFFSET.
    select_params = params + ([like_pat, like_pat] if q else []) + [limit, offset]
    sql = f"""
    SELECT l.* FROM luong l
    {where_str}
    ORDER BY {order_by}
    LIMIT ? OFFSET ?
    """
    rows = store.conn.execute(sql, select_params).fetchall()
    flows = [_flow_summary(store, r) for r in rows]
    truncated = (offset + len(flows)) < total

    return {
        "flows": flows,
        "total": total,
        "truncated": truncated,
    }


def _step_edge_meta(
    conn: sqlite3.Connection,
    pairs: list[tuple[int, int]],
) -> dict[tuple[int, int], dict[str, Any]]:
    """Tra cứu `call_order`, `control_label`, `repeat_count`, `edge_type`, `confidence` cho từng bước gọi (W3.4)."""
    meta: dict[tuple[int, int], dict[str, Any]] = {}
    seen: set[tuple[int, int]] = set()
    for caller_pk, callee_pk in pairs:
        key = (caller_pk, callee_pk)
        if key in seen:
            continue
        seen.add(key)
        rows = conn.execute(
            "SELECT loai_canh, thu_tu_goi, nhan_dieu_khien, muc_tin_cay, diem_tin_cay"
            " FROM canh"
            " WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh IN ('CALLS', 'HTTP_CALLS')"
            " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
            (caller_pk, callee_pk),
        ).fetchall()
        if not rows:
            # Cầu route <-HANDLES- handler trong luồng xuyên HTTP
            rows = conn.execute(
                "SELECT loai_canh, thu_tu_goi, nhan_dieu_khien, muc_tin_cay, diem_tin_cay"
                " FROM canh"
                " WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh = 'HANDLES'"
                " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
                (callee_pk, caller_pk),
            ).fetchall()
        if not rows:
            continue
        orders = [int(r[1]) for r in rows if r[1] is not None]
        controls = [str(r[2]) for r in rows if r[2]]
        first = rows[0]
        meta[key] = {
            "call_order": min(orders) if orders else None,
            "control_label": controls[0] if controls else None,
            "repeat_count": len(rows),
            "edge_type": str(first[0]),
            "confidence": str(first[3]),
            "confidence_score": float(first[4]),
        }
    return meta


def _step_payload(
    *,
    order: int,
    depth: int,
    node_obj: Any,
    display_label: str,
    caller_id: str | None,
    caller_label: str | None,
    line: int | None,
    edge_meta: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "order": order,
        "depth": depth,
        "node": node_json(node_obj),
        "display_label": display_label,
        "caller": caller_id,
        "caller_label": caller_label,
        "line": line,
        "call_order": edge_meta["call_order"] if edge_meta else None,
        "control_label": edge_meta["control_label"] if edge_meta else None,
        "repeat_count": edge_meta["repeat_count"] if edge_meta else 1,
        "edge_type": edge_meta["edge_type"] if edge_meta else None,
        "confidence": edge_meta["confidence"] if edge_meta else None,
        "confidence_score": edge_meta["confidence_score"] if edge_meta else None,
    }


def flow_json(store: GraphStore, flow_id: int) -> dict[str, Any]:
    """Chi tiết một luồng cùng danh sách các bước."""
    row = store.conn.execute("SELECT * FROM luong WHERE ma_luong = ?", (flow_id,)).fetchone()
    if not row:
        raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")

    summary = _flow_summary(store, row)

    step_rows = store.conn.execute(
        """
        SELECT b.thu_tu, b.do_sau, b.ma_nut, b.ma_nut_goi, b.dong_bang_chung,
               ng.id_nut AS caller_id, ng.nhan AS caller_nhan
        FROM buoc_luong b
        LEFT JOIN nut ng ON ng.ma_nut = b.ma_nut_goi
        WHERE b.ma_luong = ?
        ORDER BY b.thu_tu ASC
        """,
        (flow_id,),
    ).fetchall()

    node_pks = [r["ma_nut"] for r in step_rows]
    caller_pks = [r["ma_nut_goi"] for r in step_rows if r["ma_nut_goi"] is not None]
    nodes_by_pk = dict(zip(node_pks, store.nodes_by_pk(node_pks), strict=True)) if node_pks else {}
    owners = _owners_by_pk(store.conn, [*node_pks, *caller_pks])
    edge_meta = _step_edge_meta(
        store.conn,
        [(int(r["ma_nut_goi"]), int(r["ma_nut"])) for r in step_rows if r["ma_nut_goi"] is not None],
    )

    steps = [
        _step_payload(
            order=r["thu_tu"],
            depth=r["do_sau"],
            node_obj=nodes_by_pk[r["ma_nut"]],
            display_label=_display_label(nodes_by_pk[r["ma_nut"]].label, owners.get(r["ma_nut"])),
            caller_id=r["caller_id"],
            caller_label=(
                _display_label(r["caller_nhan"], owners.get(r["ma_nut_goi"]))
                if r["caller_nhan"]
                else None
            ),
            line=r["dong_bang_chung"],
            edge_meta=(
                edge_meta.get((int(r["ma_nut_goi"]), int(r["ma_nut"])))
                if r["ma_nut_goi"] is not None
                else None
            ),
        )
        for r in step_rows
    ]

    return {
        "flow": summary,
        "steps": steps,
    }


def trace_from_json(store: GraphStore, node_id: str, *, include_http: bool = True) -> dict[str, Any]:
    """Lấy chi tiết luồng từ một điểm vào hoặc dựng luồng trực tiếp từ nút bất kỳ."""
    try:
        node_pk = store.pk_of(node_id)
    except KeyError as exc:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}") from exc

    # 1. Đã có trong bảng luong (chỉ tái dùng khi `include_http=True`, khớp bảng đã xây mặc định)
    if include_http:
        existing = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_nut_vao = ?", (node_pk,)).fetchone()
        if existing:
            return flow_json(store, existing[0])

    # 2. Dựng trực tiếp tại chỗ
    adj = load_adjacency(store.conn, include_http=include_http)
    raw_steps, cut = trace(adj, node_pk)
    target_node = store.nodes_by_pk([node_pk])[0]

    step_pks = [s.pk for s in raw_steps]
    caller_pks = [s.caller_pk for s in raw_steps if s.caller_pk is not None]
    all_needed_pks = list(set(step_pks + caller_pks))
    nodes_map = dict(zip(all_needed_pks, store.nodes_by_pk(all_needed_pks), strict=True)) if all_needed_pks else {}
    owners = _owners_by_pk(store.conn, all_needed_pks)
    files = {nodes_map[s.pk].file for s in raw_steps if s.pk in nodes_map and nodes_map[s.pk].file}
    summary = {
        "id": 0,
        "name": target_node.label,
        "kind": "root",
        "detail": None,
        "entry": node_json(target_node),
        "steps": len(raw_steps),
        "files": max(len(files), 1),
        "depth": max((s.depth for s in raw_steps), default=0),
        "criticality": 0.0,
        "truncated": cut,
    }

    edge_meta = _step_edge_meta(
        store.conn,
        [(s.caller_pk, s.pk) for s in raw_steps if s.caller_pk is not None],
    )

    steps = [
        _step_payload(
            order=idx,
            depth=s.depth,
            node_obj=nodes_map[s.pk],
            display_label=_display_label(nodes_map[s.pk].label, owners.get(s.pk)),
            caller_id=nodes_map[s.caller_pk].id if s.caller_pk is not None and s.caller_pk in nodes_map else None,
            caller_label=(
                _display_label(nodes_map[s.caller_pk].label, owners.get(s.caller_pk))
                if s.caller_pk is not None and s.caller_pk in nodes_map
                else None
            ),
            line=s.line,
            edge_meta=edge_meta.get((s.caller_pk, s.pk)) if s.caller_pk is not None else None,
        )
        for idx, s in enumerate(raw_steps)
    ]

    return {
        "flow": summary,
        "steps": steps,
    }


def flows_for_nodes(store: GraphStore, node_pks: list[int], limit: int = 3) -> list[dict[str, Any]]:
    """FlowSummary của các luồng chứa một trong các nút; luồng có nút là điểm vào xếp trước, rồi theo điểm."""
    if not node_pks:
        return []
    placeholders = ",".join("?" for _ in node_pks)
    sql = f"""
    SELECT DISTINCT l.*,
           (l.ma_nut_vao IN ({placeholders})) AS is_entry
    FROM luong l
    JOIN buoc_luong b ON b.ma_luong = l.ma_luong
    WHERE b.ma_nut IN ({placeholders})
    ORDER BY is_entry DESC, l.diem DESC, l.ma_luong ASC
    LIMIT ?
    """
    params = list(node_pks) + list(node_pks) + [limit]
    rows = store.conn.execute(sql, params).fetchall()
    return [_flow_summary(store, r) for r in rows]
