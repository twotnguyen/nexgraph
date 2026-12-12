"""Read-only SQL diagnostics for graph integrity & parallel-edge collapse accounting.

Compatible with `graphify.diagnostics.format_diagnostic_json()` (`schema_version = 1`),
computed directly via indexed SQL queries on `graph.db` in < 5 ms.
"""
from __future__ import annotations

import sqlite3
from typing import Any

from nexgraph_engine.storage.store.graph_store import GraphStore

SCHEMA_VERSION = 1


def _scalar(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> int:
    row = conn.execute(sql, params).fetchone()
    return int(row[0]) if row and row[0] is not None else 0


def diagnose_store(store: GraphStore, *, max_examples: int = 5) -> dict[str, Any]:
    """Compute multigraph collapse metrics and integrity counts directly from SQLite."""
    conn = store.conn
    node_count = _scalar(conn, "SELECT count(*) FROM nut")
    raw_edge_count = _scalar(conn, "SELECT count(*) FROM canh")
    try:
        hyperedge_count = _scalar(conn, "SELECT count(*) FROM sieu_canh")
    except sqlite3.OperationalError:
        hyperedge_count = 0
    self_loop_edges = _scalar(conn, "SELECT count(*) FROM canh WHERE ma_nut_nguon = ma_nut_dich")
    unverified_node_count = _scalar(
        conn,
        "SELECT count(*) FROM nut WHERE nguon_goc = 'llm' AND tai_lieu LIKE 'Chưa kiểm chứng:%'",
    )
    unresolved_ref_count = _scalar(
        conn,
        "SELECT count(*) FROM tham_chieu_chua_phan_giai WHERE trang_thai = 'that_bai'",
    )
    parse_error_count = _scalar(conn, "SELECT count(*) FROM loi_phan_tich")

    # Directed parallel edge groups
    dir_row = conn.execute(
        "SELECT count(*) AS uniq_pairs,"
        " COALESCE(sum(CASE WHEN cnt > 1 THEN 1 ELSE 0 END), 0) AS multi_groups,"
        " COALESCE(sum(CASE WHEN rel_cnt > 1 THEN 1 ELSE 0 END), 0) AS rel_variant_groups,"
        " COALESCE(sum(CASE WHEN line_cnt > 1 THEN 1 ELSE 0 END), 0) AS loc_variant_groups"
        " FROM ("
        "   SELECT ma_nut_nguon, ma_nut_dich,"
        "          count(*) AS cnt,"
        "          count(DISTINCT loai_canh) AS rel_cnt,"
        "          count(DISTINCT COALESCE(dong_bang_chung, -1)) AS line_cnt"
        "   FROM canh"
        "   GROUP BY ma_nut_nguon, ma_nut_dich"
        " )"
    ).fetchone()
    directed_unique_pairs = int(dir_row[0] or 0) if dir_row else 0
    same_endpoint_group_count = int(dir_row[1] or 0) if dir_row else 0
    relation_variant_groups = int(dir_row[2] or 0) if dir_row else 0
    source_location_variant_groups = int(dir_row[3] or 0) if dir_row else 0
    directed_collapsed = max(0, raw_edge_count - directed_unique_pairs)

    # Undirected parallel edge groups (matching nx.Graph simple collapse)
    undir_unique_pairs = _scalar(
        conn,
        "SELECT count(*) FROM ("
        "  SELECT CASE WHEN ma_nut_nguon <= ma_nut_dich THEN ma_nut_nguon ELSE ma_nut_dich END AS u,"
        "         CASE WHEN ma_nut_nguon <= ma_nut_dich THEN ma_nut_dich ELSE ma_nut_nguon END AS v"
        "  FROM canh"
        "  GROUP BY u, v"
        ")",
    )
    undirected_collapsed = max(0, raw_edge_count - undir_unique_pairs)

    # Top N parallel endpoint pairs with relations & line numbers
    top_examples: list[dict[str, Any]] = []
    limit = max(0, int(max_examples))
    if limit > 0:
        pair_rows = conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, ns.id_nut, nd.id_nut, count(*) AS cnt"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " GROUP BY c.ma_nut_nguon, c.ma_nut_dich"
            " HAVING count(*) > 1"
            " ORDER BY cnt DESC, ns.id_nut ASC, nd.id_nut ASC"
            " LIMIT ?",
            (limit,),
        ).fetchall()
        for src_pk, dst_pk, src_id, dst_id, cnt in pair_rows:
            detail_rows = conn.execute(
                "SELECT loai_canh, dong_bang_chung FROM canh"
                " WHERE ma_nut_nguon = ? AND ma_nut_dich = ?"
                " ORDER BY loai_canh ASC, dong_bang_chung ASC",
                (src_pk, dst_pk),
            ).fetchall()
            relations = sorted({str(r[0]) for r in detail_rows if r[0]})
            lines = sorted({int(r[1]) for r in detail_rows if r[1] is not None})
            top_examples.append({
                "source": str(src_id),
                "target": str(dst_id),
                "edge_count": int(cnt),
                "relations": relations,
                "lines": lines,
            })

    return {
        "schema_version": SCHEMA_VERSION,
        "node_count": node_count,
        "raw_edge_count": raw_edge_count,
        "hyperedge_count": hyperedge_count,
        "self_loop_edges": self_loop_edges,
        "unverified_node_count": unverified_node_count,
        "unresolved_ref_count": unresolved_ref_count,
        "parse_error_count": parse_error_count,
        "directed_unique_endpoint_pairs": directed_unique_pairs,
        "directed_same_endpoint_collapsed_edges": directed_collapsed,
        "undirected_unique_endpoint_pairs": undir_unique_pairs,
        "undirected_same_endpoint_collapsed_edges": undirected_collapsed,
        "same_endpoint_group_count": same_endpoint_group_count,
        "relation_variant_groups": relation_variant_groups,
        "source_location_variant_groups": source_location_variant_groups,
        "top_examples": top_examples,
    }
