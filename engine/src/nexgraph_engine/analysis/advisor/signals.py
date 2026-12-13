"""Thu thập tín hiệu định lượng cho AI Upgrade Advisor từ `graph.db` (tôn trọng `scope` & `SourcePolicy`)."""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.advisor.baseline import (
    GOD_NODE_DEGREE_MIN,
    AdvisorSignalBundle,
    compute_health,
    generate_baseline_suggestions,
)
from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.bridge.to_nx import OTHER_COMMUNITY, Scope, build_nx
from nexgraph_engine.analysis.db.normalization import NORMALIZATION_RULES
from nexgraph_engine.analysis.db.service import get_db_diagnostics, get_db_schema
from nexgraph_engine.analysis.report.i18n import community_label, translate_surprising
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.storage.store.graph_store import GraphStore

GOD_NODES_LIMIT = 10
ITEMS_LIMIT = 20
OVERSIZED_FN_LINES = 80
OVERSIZED_CLASS_LINES = 200
_CALLABLE_KINDS = frozenset({"function", "method", "class", "route", "widget", "screen"})
_CLASS_HOTSPOT_KINDS = frozenset({"class", "widget", "screen"})
_SKIP_ISOLATED_KINDS = ("file", "directory", "repository", "table", "module", "package")


class InvalidScopeError(ValueError):
    """Chuỗi `scope` không hợp lệ (chỉ nhận `all`, `com:<id>`, hoặc `dir:<path>`)."""


class UnknownScopeError(KeyError):
    """Phạm vi `com:<id>` không tồn tại trong `khoi_kien_truc`."""


@dataclass(frozen=True)
class ParsedScope:
    raw: str
    kind: Literal["all", "community", "dir"]
    community_id: int | None = None
    dir_prefix: str | None = None


@dataclass(frozen=True)
class _ScopeFilter:
    scope: ParsedScope
    keep_file: Callable[[str], bool] | None
    comm_node_pks: frozenset[int]
    comm_files: frozenset[str]

    def allows_file(self, path: str) -> bool:
        if not path or path == EXTERNAL_FILE:
            return False
        if self.keep_file is not None and not self.keep_file(path):
            return False
        if self.scope.kind == "dir":
            prefix = self.scope.dir_prefix or ""
            return path == prefix or path.startswith(prefix + "/")
        if self.scope.kind == "community":
            return path in self.comm_files
        return True

    def allows_node(self, ma_nut: int, file_path: str | None) -> bool:
        if file_path == EXTERNAL_FILE:
            return False
        if self.keep_file is not None and file_path is not None and not self.keep_file(file_path):
            return False
        if self.scope.kind == "community":
            return ma_nut in self.comm_node_pks
        if self.scope.kind == "dir":
            return file_path is not None and self.allows_file(file_path)
        return True


def parse_scope(conn: sqlite3.Connection, raw_scope: str | None) -> ParsedScope:
    """Chuẩn hóa và xác thực tham số `scope` (`all` | `com:<id>` | `dir:<path>`)."""
    scope = (raw_scope or "all").strip()
    if scope == "all":
        return ParsedScope(raw="all", kind="all")
    if scope.startswith("com:"):
        raw_id = scope[4:]
        if not raw_id or not raw_id.isascii() or not raw_id.isdecimal() or len(raw_id) > 19:
            raise InvalidScopeError(f"Phạm vi cộng đồng không hợp lệ: {scope}")
        cid = int(raw_id)
        if cid > 2**63 - 1:
            raise InvalidScopeError(f"Mã cộng đồng vượt giới hạn: {scope}")
        if not conn.execute("SELECT 1 FROM khoi_kien_truc WHERE ma_khoi = ?", (cid,)).fetchone():
            raise UnknownScopeError(scope)
        return ParsedScope(raw=f"com:{cid}", kind="community", community_id=cid)
    if scope.startswith("dir:"):
        raw_dir = scope[4:].replace("\\", "/").strip("/")
        parts = [p for p in raw_dir.split("/") if p]
        if not raw_dir or not parts or any(p in (".", "..") or ":" in p for p in parts):
            raise InvalidScopeError(f"Phạm vi thư mục không hợp lệ: {scope}")
        clean = "/".join(parts)
        return ParsedScope(raw=f"dir:{clean}", kind="dir", dir_prefix=clean)
    raise InvalidScopeError(f"Phạm vi không hợp lệ (chỉ hỗ trợ all, com:<id>, dir:<path>): {scope}")


def _build_scope_filter(
    conn: sqlite3.Connection,
    scope: ParsedScope,
    keep_file: Callable[[str], bool] | None,
) -> _ScopeFilter:
    if scope.kind != "community" or scope.community_id is None:
        return _ScopeFilter(scope=scope, keep_file=keep_file, comm_node_pks=frozenset(), comm_files=frozenset())
    pks: set[int] = set()
    files: set[str] = set()
    rows = conn.execute(
        "SELECT n.ma_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi = ? AND n.loai_nut NOT IN ('repository', 'directory')",
        (scope.community_id,),
    ).fetchall()
    for ma_nut, path in rows:
        if path == EXTERNAL_FILE:
            continue
        if keep_file is not None and path is not None and not keep_file(path):
            continue
        pks.add(int(ma_nut))
        if path:
            files.add(str(path))
    return _ScopeFilter(
        scope=scope,
        keep_file=keep_file,
        comm_node_pks=frozenset(pks),
        comm_files=frozenset(files),
    )


def _allowed_community_ids(conn: sqlite3.Connection, keep_file: Callable[[str], bool] | None) -> set[int] | None:
    """Khi `keep_file` bật, chỉ giữ các cộng đồng mà mọi tệp bên trong đều được phép (tránh lộ nhãn/thành viên)."""
    if keep_file is None:
        return None
    blocked: set[int] = set()
    all_cids: set[int] = set()
    for cid, path in conn.execute(
        "SELECT DISTINCT n.ma_khoi, t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi IS NOT NULL"
    ):
        cid_int = int(cid)
        all_cids.add(cid_int)
        if path != EXTERNAL_FILE and not keep_file(str(path)):
            blocked.add(cid_int)
    return all_cids - blocked


def _collect_god_and_surprising(
    store: GraphStore,
    sf: _ScopeFilter,
    lang: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    from nexgraph_engine.adapters.graphify.analysis import god_nodes, surprising_connections

    if sf.scope.kind == "community":
        nx_scope = Scope(kind="community", value=sf.scope.raw)
        bg_keep = sf.keep_file
    else:
        nx_scope = Scope(kind="all")
        bg_keep = sf.allows_file if (sf.scope.kind == "dir" or sf.keep_file is not None) else None

    bg = build_nx(store, scope=nx_scope, keep_file=bg_keep)

    allowed_cids = _allowed_community_ids(store.conn, sf.keep_file)
    communities: list[dict[str, Any]] = []
    for cid, members in sorted(bg.communities.items()):
        if cid == OTHER_COMMUNITY:
            continue
        if allowed_cids is not None and cid not in allowed_cids:
            continue
        communities.append({
            "id": f"com:{cid}",
            "label": community_label(bg.labels.get(cid, f"Community {cid}"), lang),
            "size": len(members),
            "cohesion": round(float(bg.cohesion.get(cid, 0.0)), 4),
        })

    top_gods: list[dict[str, Any]] = []
    if bg.G.number_of_nodes() > 0:
        for item in god_nodes(bg.G, top_n=GOD_NODES_LIMIT * 5):
            attrs = bg.G.nodes[item["id"]]
            src_file = str(attrs.get("source_file") or "")
            if attrs.get("is_test") or attrs.get("kind") in ("file", "directory", "repository", "table"):
                continue
            if not src_file or not sf.allows_file(src_file):
                continue
            node = store.get_node(item["id"])
            if node is None:
                continue
            top_gods.append({
                "node_id": node.id,
                "label": node.label,
                "kind": node.kind.value,
                "file": node.file,
                "line": node.line_start,
                "degree": int(item["degree"]),
            })
            if len(top_gods) >= GOD_NODES_LIMIT:
                break

    surprising_raw: list[dict[str, Any]] = []
    if bg.G.number_of_nodes() > 1 and bg.G.number_of_edges() > 0:
        for s in surprising_connections(bg.G, bg.communities, top_n=5):
            sfiles = [f for f in s.get("source_files", []) if isinstance(f, str) and f]
            if any(not sf.allows_file(f) for f in sfiles):
                continue
            surprising_raw.append({
                "source": str(s.get("source", "")),
                "target": str(s.get("target", "")),
                "source_files": sfiles,
                "relation": str(s.get("relation", "")),
                "why": str(s.get("why") or s.get("note") or ""),
            })
    surprising = translate_surprising(surprising_raw, lang)
    return top_gods, surprising, communities


def _collect_cycles(conn: sqlite3.Connection, sf: _ScopeFilter) -> tuple[int, list[dict[str, Any]]]:
    raw = import_cycles(conn, limit=20)
    filtered = [
        {"files": list(c["files"]), "size": int(c["size"])}
        for c in raw.get("cycles", [])
        if c.get("files") and all(sf.allows_file(f) for f in c["files"])
    ]
    return len(filtered), filtered


def _collect_isolated(conn: sqlite3.Connection, sf: _ScopeFilter) -> tuple[int, list[dict[str, Any]]]:
    marks = ",".join("?" for _ in _SKIP_ISOLATED_KINDS)
    rows = conn.execute(
        f"SELECT n.ma_nut, n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, t.duong_dan_tuong_doi"
        f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        f" LEFT JOIN (SELECT ma_nut_nguon AS a, ma_nut_dich AS b, loai_canh AS t FROM canh"
        f"   UNION ALL SELECT ma_nut_dich, ma_nut_nguon, loai_canh FROM canh) nb ON nb.a = n.ma_nut"
        f" WHERE n.loai_nut NOT IN ({marks}) AND n.la_kiem_thu = 0"
        f"   AND ifnull(t.duong_dan_tuong_doi, '') <> ?"
        f"   AND NOT EXISTS ("
        f"     SELECT 1 FROM canh cd"
        f"     JOIN canh c2 ON (c2.ma_nut_nguon = cd.ma_nut_dich OR c2.ma_nut_dich = cd.ma_nut_dich)"
        f"     WHERE cd.ma_nut_nguon = n.ma_nut AND cd.loai_canh IN ('CONTAINS', 'DEFINES')"
        f"       AND c2.loai_canh NOT IN ('CONTAINS', 'DEFINES')"
        f"   )"
        f" GROUP BY n.ma_nut"
        f" HAVING sum(CASE WHEN nb.t IS NOT NULL AND nb.t NOT IN ('CONTAINS', 'DEFINES') THEN 1 ELSE 0 END) = 0"
        f" ORDER BY n.ma_nut",
        (*_SKIP_ISOLATED_KINDS, EXTERNAL_FILE),
    ).fetchall()
    total = 0
    items: list[dict[str, Any]] = []
    for ma_nut, node_id, label, kind, line, path in rows:
        if not sf.allows_node(int(ma_nut), path):
            continue
        total += 1
        if len(items) < ITEMS_LIMIT:
            items.append({
                "node_id": str(node_id),
                "label": str(label),
                "kind": str(kind),
                "file": str(path) if path else None,
                "line": int(line) if line is not None else None,
            })
    return total, items


def _collect_ambiguous_total(conn: sqlite3.Connection, sf: _ScopeFilter) -> int:
    rows = conn.execute(
        "SELECT ns.ma_nut, ts.duong_dan_tuong_doi, nd.ma_nut, td.duong_dan_tuong_doi"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.muc_tin_cay = 'AMBIGUOUS'"
    ).fetchall()
    return sum(
        1 for sa, sf_path, da, df_path in rows
        if sf.allows_node(int(sa), sf_path) and sf.allows_node(int(da), df_path)
    )


def _collect_parse_errors(conn: sqlite3.Connection, sf: _ScopeFilter) -> tuple[int, list[dict[str, Any]]]:
    rows = conn.execute(
        "SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet"
        " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " ORDER BY t.duong_dan_tuong_doi, l.loai"
    ).fetchall()
    total = 0
    items: list[dict[str, Any]] = []
    for path, kind, detail in rows:
        if not sf.allows_file(str(path)):
            continue
        total += 1
        if len(items) < ITEMS_LIMIT:
            items.append({
                "file": str(path),
                "kind": str(kind),
                "detail": str(detail) if detail is not None else None,
            })
    return total, items


def _collect_tested_pks(conn: sqlite3.Connection, keep_file: Callable[[str], bool] | None) -> set[int]:
    rows = conn.execute(
        "SELECT c.ma_nut_nguon, tt.duong_dan_tuong_doi"
        " FROM canh c"
        " JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep tt ON tt.ma_tep = nt.ma_tep"
        " WHERE c.loai_canh = 'TESTED_BY'"
    ).fetchall()
    out: set[int] = set()
    for src_pk, test_file in rows:
        if keep_file is not None and test_file is not None and not keep_file(str(test_file)):
            continue
        out.add(int(src_pk))
    return out


def _collect_test_gaps(
    conn: sqlite3.Connection,
    sf: _ScopeFilter,
    top_gods: list[dict[str, Any]],
    tested_pks: set[int],
) -> tuple[int, list[dict[str, Any]]]:
    candidates: list[tuple[int, dict[str, Any]]] = []
    seen_ids: set[str] = set()

    entry_rows = conn.execute(
        "SELECT l.loai_vao, n.ma_nut, n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, t.duong_dan_tuong_doi"
        " FROM luong l"
        " JOIN nut n ON n.ma_nut = l.ma_nut_vao"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.la_kiem_thu = 0"
        " ORDER BY l.diem DESC, l.ma_luong LIMIT 30"
    ).fetchall()
    for entry_kind, ma_nut, node_id, label, kind, line, path in entry_rows:
        if not sf.allows_node(int(ma_nut), path) or str(node_id) in seen_ids:
            continue
        seen_ids.add(str(node_id))
        candidates.append((int(ma_nut), {
            "node_id": str(node_id),
            "label": str(label),
            "kind": str(kind),
            "file": str(path) if path else None,
            "line": int(line) if line is not None else None,
            "reason": "entrypoint",
            "entry_kind": str(entry_kind),
        }))

    if top_gods:
        god_ids = [g["node_id"] for g in top_gods]
        marks = ",".join("?" for _ in god_ids)
        pk_map = {
            str(r[0]): int(r[1])
            for r in conn.execute(f"SELECT id_nut, ma_nut FROM nut WHERE id_nut IN ({marks})", god_ids)
        }
        for g in top_gods:
            nid = g["node_id"]
            pk = pk_map.get(nid)
            if pk is None or nid in seen_ids:
                continue
            seen_ids.add(nid)
            candidates.append((pk, {
                "node_id": nid,
                "label": g["label"],
                "kind": g["kind"],
                "file": g["file"],
                "line": g["line"],
                "reason": "central_node",
                "degree": g["degree"],
            }))

    capped = candidates[:ITEMS_LIMIT]
    gaps = [item for pk, item in capped if pk not in tested_pks]
    return len(capped), gaps


def _collect_hotspots_and_flows(
    conn: sqlite3.Connection,
    sf: _ScopeFilter,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    oversized: list[dict[str, Any]] = []
    rows = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.la_kiem_thu = 0"
        "   AND n.loai_nut IN ('function', 'method', 'class', 'widget', 'screen')"
        "   AND n.dong_bat_dau IS NOT NULL AND n.dong_ket_thuc IS NOT NULL"
        "   AND t.duong_dan_tuong_doi <> ?"
        " ORDER BY (n.dong_ket_thuc - n.dong_bat_dau + 1) DESC, n.ma_nut",
        (EXTERNAL_FILE,),
    ).fetchall()
    for ma_nut, node_id, label, kind, start, end, path in rows:
        if not sf.allows_node(int(ma_nut), path):
            continue
        lines = int(end) - int(start) + 1
        threshold = OVERSIZED_CLASS_LINES if kind in _CLASS_HOTSPOT_KINDS else OVERSIZED_FN_LINES
        if lines < threshold:
            continue
        oversized.append({
            "node_id": str(node_id),
            "label": str(label),
            "kind": str(kind),
            "file": str(path),
            "line_start": int(start),
            "line_end": int(end),
            "lines": lines,
        })
        if len(oversized) >= 10:
            break

    deep_flows: list[dict[str, Any]] = []
    flow_rows = conn.execute(
        "SELECT l.ma_luong, l.ten, l.loai_vao, l.do_sau, l.so_buoc, l.so_tep,"
        "       n.ma_nut, n.id_nut, n.dong_bat_dau, t.duong_dan_tuong_doi"
        " FROM luong l"
        " JOIN nut n ON n.ma_nut = l.ma_nut_vao"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY l.do_sau DESC, l.so_buoc DESC, l.ma_luong LIMIT 20"
    ).fetchall()
    for fid, name, entry_kind, depth, steps, files_cnt, ma_nut, entry_id, line, path in flow_rows:
        if not sf.allows_node(int(ma_nut), path):
            continue
        if sf.keep_file is not None and not _flow_allowed(conn, int(fid), sf.keep_file):
            continue
        deep_flows.append({
            "flow_id": int(fid),
            "name": str(name),
            "entry_node_id": str(entry_id),
            "entry_kind": str(entry_kind),
            "depth": int(depth),
            "steps": int(steps),
            "files": int(files_cnt),
            "file": str(path) if path else None,
            "line": int(line) if line is not None else None,
        })
        if len(deep_flows) >= 5:
            break
    return oversized, deep_flows


def _flow_allowed(conn: sqlite3.Connection, flow_id: int, keep_file: Callable[[str], bool]) -> bool:
    rows = conn.execute(
        "SELECT DISTINCT t.duong_dan_tuong_doi"
        " FROM buoc_luong b"
        " JOIN nut n ON n.ma_nut = b.ma_nut OR n.ma_nut = b.ma_nut_goi"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE b.ma_luong = ?",
        (flow_id,),
    ).fetchall()
    return all(str(r[0]) == EXTERNAL_FILE or keep_file(str(r[0])) for r in rows)


def _collect_scope_counts(
    conn: sqlite3.Connection,
    sf: _ScopeFilter,
    tested_pks: set[int],
) -> tuple[int, int, int, int, int]:
    prod_files = 0
    test_files = 0
    for path, is_test in conn.execute("SELECT duong_dan_tuong_doi, la_kiem_thu FROM tep"):
        if not sf.allows_file(str(path)):
            continue
        if is_test:
            test_files += 1
        else:
            prod_files += 1

    prod_symbols = 0
    prod_callables = 0
    tested_callables = 0
    for ma_nut, kind, is_test, path in conn.execute(
        "SELECT n.ma_nut, n.loai_nut, n.la_kiem_thu, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository')"
    ):
        if is_test or not sf.allows_node(int(ma_nut), path):
            continue
        prod_symbols += 1
        if kind in _CALLABLE_KINDS:
            prod_callables += 1
            if int(ma_nut) in tested_pks:
                tested_callables += 1
    return prod_files, test_files, prod_symbols, prod_callables, tested_callables


def _collect_db_signals(
    store: GraphStore,
    root: Path,
    sf: _ScopeFilter,
) -> tuple[str, dict[str, Any], list[dict[str, Any]], list[str], list[dict[str, Any]]]:
    db_keep = sf.keep_file if sf.scope.kind == "all" else sf.allows_file
    schema = get_db_schema(store, root, keep_file=db_keep)
    # Gợi ý chuẩn hoá (info) là bài học thiết kế, không phải vấn đề: không tính vào điểm và số vấn đề CSDL của advisor.
    diagnostics = [d for d in get_db_diagnostics(store, root, keep_file=db_keep) if d["rule"] not in NORMALIZATION_RULES]

    tables = list(schema.get("tables", []))
    relations = list(schema.get("relations", []))
    if sf.scope.kind != "all":
        tables = [t for t in tables if t.get("file") is not None and sf.allows_file(str(t["file"]))]
        allowed_tids = {str(t["id"]) for t in tables}
        relations = [
            r for r in relations
            if r["source_table_id"] in allowed_tids and r["target_table_id"] in allowed_tids
        ]
        diagnostics = [
            d for d in diagnostics
            if d["table_id"] in allowed_tids
            and (d.get("file") is None or sf.allows_file(str(d["file"])))
        ]

    status = "ready" if tables else ("needs_reindex" if schema.get("status") == "needs_reindex" and sf.scope.kind == "all" else "empty")
    schema_names = sorted({str(t["schema"]) for t in tables})
    if "public" in schema_names:
        schema_names = ["public", *[s for s in schema_names if s != "public"]]
    sources_detected = sorted({str(t["source"]) for t in tables})
    stats = {
        "tables": sum(1 for t in tables if t.get("kind") != "view"),
        "views": sum(1 for t in tables if t.get("kind") == "view"),
        "columns": sum(len(t.get("columns", [])) for t in tables),
        "foreign_keys": len(relations),
        "cascade_edges": sum(1 for r in relations if r.get("on_delete") == "CASCADE"),
        "sources_detected": sources_detected,
    }
    return status, stats, tables, schema_names, diagnostics


def _build_context_summary(
    *,
    scope_raw: str,
    bundle: AdvisorSignalBundle,
    health: dict[str, Any],
    db_status: str,
    db_stats: dict[str, Any],
    db_schemas: list[str],
) -> dict[str, Any]:
    ap = bundle.arch_pattern
    db_summary = (
        {
            "status": db_status,
            "schemas": db_schemas[:8],
            "tables_sample": [
                {
                    "id": t["id"],
                    "full_name": t["full_name"],
                    "kind": t["kind"],
                    "columns": len(t.get("columns", [])),
                    "indexes": len(t.get("indexes", [])),
                    "has_cascade_in": bool(t.get("has_cascade_in")),
                    "file": t.get("file"),
                    "line": t.get("line_start"),
                }
                for t in bundle.db_tables[:15]
            ],
            "diagnostics": [
                {
                    "rule": d["rule"],
                    "severity": d["severity"],
                    "table_id": d["table_id"],
                    "title": d["title"],
                    "file": d.get("file"),
                    "line": d.get("line"),
                }
                for d in bundle.db_diagnostics[:12]
            ],
        }
        if bundle.db_tables
        else None
    )
    return {
        "scope": scope_raw,
        "stats": {
            "prod_files": bundle.prod_files_count,
            "test_files": bundle.test_files_count,
            "symbols": bundle.prod_symbols_count,
            "communities": len(bundle.communities),
            "db_tables": db_stats["tables"],
            "db_views": db_stats["views"],
            "db_foreign_keys": db_stats["foreign_keys"],
        },
        "arch_pattern": {
            "primary_id": ap["primary_id"],
            "primary_name": ap["primary_name"],
            "confidence": ap["confidence"],
            "frameworks": list(ap.get("frameworks", []))[:8],
            "secondary_tags": list(ap.get("secondary_tags", []))[:8],
            "violations_count": int(ap.get("violations_count", 0)),
            "layers": [
                {
                    "id": l["id"],
                    "label": l["label"],
                    "role": l["role"],
                    "files": l["files"],
                    "symbols": l["symbols"],
                }
                for l in ap.get("layers", [])[:8]
            ],
            "violating_flows": [f for f in ap.get("layer_flows", []) if f.get("is_violation")][:6],
        },
        "health": health,
        "top_god_nodes": bundle.top_god_nodes[:8],
        "cycles": bundle.cycles_items[:6],
        "isolated_sample": bundle.isolated_items[:8],
        "test_gaps_sample": bundle.test_gaps[:8],
        "hotspots_sample": bundle.oversized_hotspots[:6],
        "deep_flows_sample": bundle.deep_flows[:5],
        "surprising_connections": bundle.surprising[:5],
        "parse_errors_sample": bundle.parse_errors_items[:6],
        "db_summary": db_summary,
    }


def collect_advisor_signals(
    store: GraphStore,
    root: Path,
    *,
    project_id: str | None = None,
    scope: str = "all",
    lang: str = "vi",
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Thu thập đầy đủ tín hiệu Advisor, tính Health Score, sinh Baseline 3 cấp và `context_summary` an toàn."""
    if lang not in ("vi", "en"):
        raise ValueError(f"Ngôn ngữ không hỗ trợ: {lang}")

    parsed_scope = parse_scope(store.conn, scope)
    sf = _build_scope_filter(store.conn, parsed_scope, keep_file)

    arch_pattern = detect_arch_pattern(store, root, lang=lang, keep_file=sf.allows_file)
    db_status, db_stats, db_tables, db_schemas, db_diagnostics = _collect_db_signals(store, root, sf)
    top_gods, surprising, communities = _collect_god_and_surprising(store, sf, lang)
    flagged_gods = [g for g in top_gods if int(g["degree"]) >= GOD_NODE_DEGREE_MIN]
    cycles_total, cycles_items = _collect_cycles(store.conn, sf)
    isolated_total, isolated_items = _collect_isolated(store.conn, sf)
    ambiguous_total = _collect_ambiguous_total(store.conn, sf)
    parse_errors_total, parse_errors_items = _collect_parse_errors(store.conn, sf)
    tested_pks = _collect_tested_pks(store.conn, sf.keep_file)
    key_candidates_count, test_gaps = _collect_test_gaps(store.conn, sf, top_gods, tested_pks)
    oversized_hotspots, deep_flows = _collect_hotspots_and_flows(store.conn, sf)
    prod_files_count, test_files_count, prod_symbols_count, prod_callables_count, tested_callables_count = (
        _collect_scope_counts(store.conn, sf, tested_pks)
    )

    bundle = AdvisorSignalBundle(
        prod_files_count=prod_files_count,
        test_files_count=test_files_count,
        prod_symbols_count=prod_symbols_count,
        prod_callables_count=prod_callables_count,
        tested_callables_count=tested_callables_count,
        key_candidates_count=key_candidates_count,
        arch_pattern=arch_pattern,
        communities=communities,
        db_tables=db_tables,
        db_diagnostics=db_diagnostics,
        top_god_nodes=top_gods,
        flagged_god_nodes=flagged_gods,
        surprising=surprising,
        cycles_total=cycles_total,
        cycles_items=cycles_items,
        isolated_total=isolated_total,
        isolated_items=isolated_items,
        ambiguous_total=ambiguous_total,
        parse_errors_total=parse_errors_total,
        parse_errors_items=parse_errors_items,
        test_gaps=test_gaps,
        oversized_hotspots=oversized_hotspots,
        deep_flows=deep_flows,
    )

    health = compute_health(bundle)
    baseline = generate_baseline_suggestions(bundle, lang=lang)
    context_summary = _build_context_summary(
        scope_raw=parsed_scope.raw,
        bundle=bundle,
        health=health,
        db_status=db_status,
        db_stats=db_stats,
        db_schemas=db_schemas,
    )

    last_run = store.last_completed_run()
    indexed_at = int(last_run[0]) if last_run and last_run[0] is not None else None
    index_commit = str(last_run[1]) if last_run and last_run[1] is not None else None
    pid = project_id or store.project_id() or ""

    return {
        "project_id": pid,
        "scope": parsed_scope.raw,
        "lang": lang,
        "index_commit": index_commit,
        "indexed_at": indexed_at,
        "health": health,
        "baseline_suggestions": baseline,
        "signals": {
            "arch_pattern": arch_pattern,
            "db_status": db_status,
            "db_stats": db_stats,
            "db_diagnostics": db_diagnostics,
            "god_nodes": top_gods,
            "surprising_connections": surprising,
            "cycles": {"total": cycles_total, "items": cycles_items},
            "isolated": {"total": isolated_total, "items": isolated_items},
            "ambiguous_edges": {"total": ambiguous_total},
            "parse_errors": {"total": parse_errors_total, "items": parse_errors_items},
            "test_gaps": {"total": len(test_gaps), "items": test_gaps},
            "code_hotspots": {
                "oversized": oversized_hotspots,
                "deep_flows": deep_flows,
            },
            "communities": communities,
        },
        "context_summary": context_summary,
    }
