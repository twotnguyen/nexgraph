"""Truy vấn các luồng thực thi (F11)."""
from __future__ import annotations

import hashlib
import logging
import sqlite3
from collections import defaultdict
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.flows.build import MAX_DEPTH, TraceBoundary, load_adjacency, trace_with_boundaries
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.index.call_order import analyze_file_calls
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json

logger = logging.getLogger(__name__)
VALID_KINDS = {"main", "route", "cli", "event", "root"}
VALID_VIEWS = ("bfs", "code_order")
_MAX_FLOW_SOURCE_BYTES = 2 * 1024 * 1024
_BOUNDARY_BUILTIN_IGNORE = frozenset({
    "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "range",
    "print", "enumerate", "zip", "min", "max", "sum", "any", "all", "sorted", "reversed",
    "isinstance", "issubclass", "hasattr", "getattr", "setattr", "super", "type", "object",
    "Exception", "ValueError", "TypeError", "RuntimeError", "KeyError", "IndexError",
    "require", "Promise", "Array", "Object", "Map", "Set", "String", "Number", "Boolean",
    "Math", "JSON", "Date", "Error", "console", "parseInt", "parseFloat",
})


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
            "SELECT loai_canh, thu_tu_goi, nhan_dieu_khien, muc_tin_cay, diem_tin_cay, dong_bang_chung"
            " FROM canh"
            " WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh IN ('CALLS', 'HTTP_CALLS')"
            " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
            (caller_pk, callee_pk),
        ).fetchall()
        if not rows:
            # Cầu route <-HANDLES- handler trong luồng xuyên HTTP
            rows = conn.execute(
                "SELECT loai_canh, thu_tu_goi, nhan_dieu_khien, muc_tin_cay, diem_tin_cay, dong_bang_chung"
                " FROM canh"
                " WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh = 'HANDLES'"
                " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
                (callee_pk, caller_pk),
            ).fetchall()
        if not rows:
            continue
        orders = [int(r[1]) for r in rows if r[1] is not None]
        controls = [str(r[2]) for r in rows if r[2]]
        edge_lines = tuple(int(r[5]) for r in rows if r[5] is not None)
        first = rows[0]
        meta[key] = {
            "call_order": min(orders) if orders else None,
            "control_label": controls[0] if controls else None,
            "repeat_count": len(rows),
            "edge_type": str(first[0]),
            "confidence": str(first[3]),
            "confidence_score": float(first[4]),
            "edge_lines": edge_lines,
        }
    return meta


def _target_name_candidates(label: str, qualified_name: str) -> set[str]:
    names: set[str] = set()
    bare = (label or "").removesuffix("()").strip()
    if bare:
        names.add(bare)
        names.add(bare.rsplit(".", 1)[-1])
    short_q = (qualified_name or "").split("::", 1)[-1].removesuffix("()").strip()
    if short_q:
        names.add(short_q.rsplit(".", 1)[-1])
    return {n for n in names if n}


class _CallerSourceInspector:
    """Đọc tệp caller an toàn trong `root`, kiểm SHA-256 với `tep.ma_bam` và trích `call_sites`."""

    def __init__(
        self,
        store: GraphStore,
        root: Path,
        caller_files: set[str],
        source: SourcePolicy | None = None,
    ) -> None:
        self._root = Path(root)
        self._file_meta: dict[str, tuple[str, str]] = {}
        self._db_parse_errors: dict[str, tuple[str, str | None]] = {}
        clean_files = sorted(
            f
            for f in caller_files
            if f
            and f != EXTERNAL_FILE
            and not is_source_path(f)
            and (source is None or source.allows(f))
        )
        if clean_files:
            for start in range(0, len(clean_files), 400):
                chunk = clean_files[start:start + 400]
                marks = ",".join("?" * len(chunk))
                for r in store.conn.execute(
                    f"SELECT duong_dan_tuong_doi, ngon_ngu, ma_bam FROM tep WHERE duong_dan_tuong_doi IN ({marks})",
                    chunk,
                ):
                    self._file_meta[str(r["duong_dan_tuong_doi"])] = (str(r["ngon_ngu"]), str(r["ma_bam"]))
                for r in store.conn.execute(
                    f"SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet FROM loi_phan_tich l"
                    f" JOIN tep t ON t.ma_tep = l.ma_tep WHERE t.duong_dan_tuong_doi IN ({marks})"
                    " ORDER BY l.ma_loi",
                    chunk,
                ):
                    self._db_parse_errors.setdefault(str(r["duong_dan_tuong_doi"]), (str(r["loai"]), r["chi_tiet"]))
        self._parsed: dict[str, tuple[str, Any]] = {}

    def _inspect_file(self, rel_path: str | None) -> tuple[str, Any]:
        if not rel_path or rel_path not in self._file_meta:
            return ("unavailable", None)
        if rel_path in self._parsed:
            return self._parsed[rel_path]
        lang, expected_sha = self._file_meta[rel_path]
        res: tuple[str, Any]
        try:
            _, disk_bytes = read_contained_bytes(self._root, rel_path, max_bytes=_MAX_FLOW_SOURCE_BYTES)
        except FileNotFoundError:
            logger.debug("Tệp caller đã lập chỉ mục không còn trên đĩa: %s", rel_path)
            res = ("mismatch", None)
            self._parsed[rel_path] = res
            return res
        except (UnsafeProjectPathError, FileTooLargeError, OSError) as exc:
            logger.warning("Không đọc được tệp caller %s: %s", rel_path, exc)
            res = ("unavailable", None)
            self._parsed[rel_path] = res
            return res
        if hashlib.sha256(disk_bytes).hexdigest() != expected_sha:
            res = ("mismatch", None)
            self._parsed[rel_path] = res
            return res
        analyzer = analyze_file_calls(lang, disk_bytes, rel_path=rel_path)
        res = ("unsupported", None) if analyzer is None else ("ok", analyzer)
        self._parsed[rel_path] = res
        return res

    def is_unsupported(self, rel_path: str | None) -> bool:
        status, _ = self._inspect_file(rel_path)
        return status == "unsupported"

    def file_missing_reason(self, rel_path: str | None) -> tuple[str, str] | None:
        if not rel_path:
            return ("source_unavailable", "Bước không có tệp nguồn.")
        status, analyzer = self._inspect_file(rel_path)
        if status == "mismatch":
            return ("revision_mismatch", f"Tệp {rel_path} đã đổi trên đĩa so với bản lập chỉ mục.")
        if status == "unsupported":
            return ("unsupported_language", f"Ngôn ngữ của {rel_path} chưa hỗ trợ trích nhánh AST chi tiết.")
        if status == "unavailable":
            return ("source_unavailable", f"Không đọc được tệp nguồn {rel_path}.")
        if rel_path in self._db_parse_errors:
            err_kind, err_detail = self._db_parse_errors[rel_path]
            return ("ast_parse_error", f"Lỗi phân tích cú pháp ({err_kind}) trong {rel_path}: {err_detail or ''}".strip())
        if analyzer is not None and getattr(analyzer, "has_parse_error", False):
            return ("ast_parse_error", f"Phát hiện lỗi cú pháp AST trong {rel_path}; giữ fallback code_order.")
        return None

    def step_sites(
        self,
        caller_node: Any,
        callee_node: Any,
        edge_meta: dict[str, Any] | None,
        *,
        include_guards: bool = False,
        include_effects: bool = False,
    ) -> tuple[list[dict[str, Any]] | None, bool]:
        if caller_node is None:
            return (None, False)
        status, analyzer = self._inspect_file(caller_node.file)
        if status == "mismatch":
            return (None, True)
        if status == "unsupported" or status != "ok" or analyzer is None:
            return (None, False)
        edge_type = edge_meta.get("edge_type") if edge_meta else None
        if edge_type == "HANDLES":
            return (None, False)
        if include_guards or include_effects:
            sites: list[Any] = analyzer.rich_sites_in_span(
                caller_node.line_start,
                caller_node.line_end,
                is_file=(caller_node.kind == NodeKind.FILE),
                editor_col=True,
            )
        else:
            sites = analyzer.sites_in_span(
                caller_node.line_start,
                caller_node.line_end,
                is_file=(caller_node.kind == NodeKind.FILE),
                editor_col=True,
            )
        if not sites:
            return (None, False)
        edge_lines = set(edge_meta.get("edge_lines") or ()) if edge_meta else set()
        if edge_type == "HTTP_CALLS":
            matched = [s for s in sites if s.line in edge_lines] if edge_lines else []
        else:
            target_names = _target_name_candidates(callee_node.label, callee_node.qualified_name)
            matched = [s for s in sites if s.callee_name and s.callee_name in target_names]
            if not matched and edge_lines:
                matched = [s for s in sites if s.line in edge_lines]
        if not matched:
            return (None, False)
        fallback_name = (callee_node.label or "").removesuffix("()").strip() or callee_node.id
        db_has_err = caller_node.file in self._db_parse_errors if caller_node.file else False
        payloads: list[dict[str, Any]] = []
        for idx, s in enumerate(matched):
            item: dict[str, Any] = {
                "order": idx,
                "line": s.line,
                "col": s.col,
                "start_byte": s.start_byte,
                "target_name": s.callee_name or fallback_name,
                "target_id": callee_node.id,
                "control_label": s.control_label,
            }
            if include_guards:
                item["guards"] = [g.to_dict() for g in s.guards]
                item["guard_expression"] = s.guard_expression
                item["early_exits"] = [g.to_dict() for g in s.early_exits]
                if s.parallel_group is not None:
                    item["parallel_group"] = s.parallel_group.to_dict()
                if s.callback_boundary is not None:
                    item["callback_boundary"] = s.callback_boundary
                if s.ast_error or db_has_err:
                    item["missing_reason"] = s.missing_reason or "ast_parse_error"
            if include_effects:
                effs = [e.to_dict() for e in s.effects]
                if edge_type == "HTTP_CALLS" and not any(e.get("category") == "http" for e in effs):
                    effs.append({"category": "http", "detail": callee_node.label, "line": s.line})
                item["effects"] = effs
            payloads.append(item)
        return (payloads, False)

    def all_sites_for_node(self, node_obj: Any) -> tuple[list[Any] | None, bool]:
        if node_obj is None:
            return (None, False)
        status, analyzer = self._inspect_file(node_obj.file)
        if status == "mismatch":
            return (None, True)
        if status != "ok" or analyzer is None:
            return (None, False)
        sites = analyzer.sites_in_span(
            node_obj.line_start,
            node_obj.line_end,
            is_file=(node_obj.kind == NodeKind.FILE),
            editor_col=True,
        )
        return (sites, False)


def _step_payload(
    *,
    order: int,
    depth: int,
    node_obj: Any,
    display_label: str,
    caller_id: str | None,
    caller_label: str | None,
    caller_file: str | None = None,
    line: int | None,
    edge_meta: dict[str, Any] | None,
    call_sites: list[dict[str, Any]] | None = None,
    revision_mismatch: bool = False,
    include_guards: bool = False,
    include_effects: bool = False,
    missing_reason: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "order": order,
        "depth": depth,
        "node": node_json(node_obj),
        "display_label": display_label,
        "caller": caller_id,
        "caller_label": caller_label,
        "caller_file": caller_file,
        "line": line,
        "call_order": edge_meta["call_order"] if edge_meta else None,
        "control_label": edge_meta["control_label"] if edge_meta else None,
        "repeat_count": edge_meta["repeat_count"] if edge_meta else 1,
        "edge_type": edge_meta["edge_type"] if edge_meta else None,
        "confidence": edge_meta["confidence"] if edge_meta else None,
        "confidence_score": edge_meta["confidence_score"] if edge_meta else None,
    }
    if revision_mismatch:
        out["revision_mismatch"] = True
    elif call_sites:
        out["call_sites"] = call_sites

    if include_guards:
        first_site = call_sites[0] if (call_sites and not revision_mismatch) else None
        out["guards"] = list(first_site.get("guards") or []) if first_site else []
        out["guard_expression"] = first_site.get("guard_expression") if first_site else None
        out["early_exits"] = list(first_site.get("early_exits") or []) if first_site else []
        if first_site and first_site.get("parallel_group") is not None:
            out["parallel_group"] = first_site["parallel_group"]
        if first_site and first_site.get("callback_boundary") is not None:
            out["callback_boundary"] = first_site["callback_boundary"]
        effective_reason = missing_reason or (first_site.get("missing_reason") if first_site else None)
        if effective_reason:
            out["missing_reason"] = effective_reason

    if include_effects:
        effs: list[dict[str, Any]] = []
        if call_sites and not revision_mismatch:
            for site in call_sites:
                effs.extend(site.get("effects") or [])
        elif edge_meta and edge_meta.get("edge_type") == "HTTP_CALLS":
            effs.append({"category": "http", "detail": display_label, "line": line})
        out["effects"] = effs
    return out


def _validate_flow_options(view: str, depth: int | None) -> None:
    if view not in VALID_VIEWS:
        raise ApiError(400, "bad_param", f"Chế độ xem không hợp lệ: {view}")
    if depth is not None and (isinstance(depth, bool) or int(depth) < 1):
        raise ApiError(400, "bad_param", "depth phải >= 1")


def _node_allowed_by_source(source: SourcePolicy | None, node_obj: Any) -> bool:
    if source is None or node_obj is None:
        return True
    if node_obj.kind == NodeKind.DIRECTORY:
        return source.allows(node_obj.id.removesuffix("#directory"), directory=True)
    if node_obj.file is None or node_obj.file == EXTERNAL_FILE:
        return True
    return source.allows(node_obj.file)


def _db_sites_for_step(
    conn: sqlite3.Connection,
    caller_pk: int,
    callee_pk: int,
    caller_obj: Any,
    callee_obj: Any,
    edge_meta: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    edge_type = edge_meta.get("edge_type") if edge_meta else None
    if edge_type == "HANDLES":
        rows = conn.execute(
            "SELECT loai_canh, dong_bang_chung, cot_bang_chung, thu_tu_goi, nhan_dieu_khien, muc_tin_cay"
            " FROM canh WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh = 'HANDLES'"
            " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
            (callee_pk, caller_pk),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT loai_canh, dong_bang_chung, cot_bang_chung, thu_tu_goi, nhan_dieu_khien, muc_tin_cay"
            " FROM canh WHERE ma_nut_nguon = ? AND ma_nut_dich = ? AND loai_canh IN ('CALLS', 'HTTP_CALLS')"
            " ORDER BY COALESCE(thu_tu_goi, 2147483647) ASC, dong_bang_chung ASC, ma_canh ASC",
            (caller_pk, callee_pk),
        ).fetchall()
    fallback_name = (callee_obj.label or "").removesuffix("()").strip() or callee_obj.id
    out: list[dict[str, Any]] = []
    for idx, r in enumerate(rows):
        out.append({
            "order": idx,
            "line": int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None,
            "col": int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None,
            "start_byte": None,
            "target_name": fallback_name,
            "target_id": callee_obj.id,
            "control_label": str(r["nhan_dieu_khien"]) if r["nhan_dieu_khien"] else None,
            "edge_type": str(r["loai_canh"]),
            "confidence": str(r["muc_tin_cay"]),
            "source": "db",
        })
    return out


def _build_code_order_call_sites(
    store: GraphStore,
    steps: list[dict[str, Any]],
    step_pairs: list[tuple[int, int | None, int]],
    nodes_by_pk: dict[int, Any],
    edge_meta: dict[tuple[int, int], dict[str, Any]],
    *,
    has_inspector: bool,
    source: SourcePolicy | None,
    inspector: _CallerSourceInspector | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Gom danh sách `call_sites` theo thứ tự thực tế trong mã nguồn (không bịa bước từ `repeat_count`)."""
    step_order_by_pk: dict[int, int] = {}
    for step_idx, _caller_pk, npk in step_pairs:
        step_order_by_pk.setdefault(npk, step_idx)

    collected: list[tuple[tuple[int, int, int, int, int], dict[str, Any]]] = []
    any_mismatch = False
    for idx, (step_idx, caller_pk, npk) in enumerate(step_pairs):
        if caller_pk is None:
            continue
        step = steps[idx]
        if step.get("revision_mismatch"):
            any_mismatch = True
            continue
        caller_obj = nodes_by_pk.get(caller_pk)
        callee_obj = nodes_by_pk.get(npk)
        if caller_obj is None or callee_obj is None:
            continue
        if not _node_allowed_by_source(source, caller_obj) or not _node_allowed_by_source(source, callee_obj):
            continue
        caller_step_ord = step_order_by_pk.get(caller_pk, 0)
        em = edge_meta.get((caller_pk, npk))
        ast_sites = step.get("call_sites")
        if ast_sites:
            for site in ast_sites:
                line_val = int(site["line"]) if site.get("line") is not None else 0
                col_val = int(site["col"]) if site.get("col") is not None else 0
                sb_val = int(site["start_byte"]) if site.get("start_byte") is not None else 0
                entry_payload: dict[str, Any] = {
                    "step_order": step["order"],
                    "caller_id": step["caller"],
                    "caller_label": step["caller_label"],
                    "caller_file": step["caller_file"],
                    "target_id": site.get("target_id") or callee_obj.id,
                    "target_name": site.get("target_name") or callee_obj.label,
                    "line": site.get("line"),
                    "col": site.get("col"),
                    "start_byte": site.get("start_byte"),
                    "control_label": site.get("control_label"),
                    "edge_type": step.get("edge_type"),
                    "confidence": step.get("confidence"),
                    "source": "ast",
                }
                for opt_key in (
                    "guards",
                    "guard_expression",
                    "early_exits",
                    "parallel_group",
                    "callback_boundary",
                    "effects",
                    "missing_reason",
                ):
                    if opt_key in site:
                        entry_payload[opt_key] = site[opt_key]
                collected.append((
                    (caller_step_ord, line_val, col_val, sb_val, step_idx),
                    entry_payload,
                ))
        elif (
            not has_inspector
            or (em and em.get("edge_type") == "HANDLES")
            or (inspector is not None and inspector.is_unsupported(caller_obj.file))
            or bool(step.get("missing_reason"))
        ):
            db_sites = _db_sites_for_step(store.conn, caller_pk, npk, caller_obj, callee_obj, em)
            for db_idx, site in enumerate(db_sites):
                line_val = int(site["line"]) if site.get("line") is not None else 0
                col_val = int(site["col"]) if site.get("col") is not None else 0
                entry_payload = {
                    "step_order": step["order"],
                    "caller_id": step["caller"],
                    "caller_label": step["caller_label"],
                    "caller_file": step["caller_file"],
                    "target_id": site["target_id"],
                    "target_name": site["target_name"],
                    "line": site["line"],
                    "col": site["col"],
                    "start_byte": None,
                    "control_label": site["control_label"],
                    "edge_type": site["edge_type"],
                    "confidence": site["confidence"],
                    "source": "db",
                }
                if step.get("missing_reason"):
                    entry_payload["missing_reason"] = step["missing_reason"]
                collected.append((
                    (caller_step_ord, line_val, col_val, db_idx, step_idx),
                    entry_payload,
                ))

    collected.sort(key=lambda item: item[0])
    ordered: list[dict[str, Any]] = []
    for order_idx, (_key, item) in enumerate(collected):
        ordered.append({"order": order_idx, **item})
    return ordered, any_mismatch


def _candidate_dict(node_obj: Any) -> dict[str, Any]:
    return {
        "id": node_obj.id,
        "label": node_obj.label,
        "kind": node_obj.kind.value,
        "file": None if node_obj.file == EXTERNAL_FILE else node_obj.file,
        "line_start": node_obj.line_start,
    }


def _lookup_polymorphic_candidates(
    store: GraphStore,
    ref_name: str,
    *,
    source: SourcePolicy | None,
) -> list[dict[str, Any]]:
    bare = ref_name.rsplit(".", 1)[-1].removesuffix("()").strip()
    if not bare or bare in _BOUNDARY_BUILTIN_IGNORE:
        return []
    rows = store.conn.execute(
        "SELECT n.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.la_kiem_thu = 0 AND n.loai_nut IN ('function', 'method', 'class')"
        " AND (n.nhan = ? OR n.nhan = ? OR n.ten_day_du LIKE ?)",
        (bare, f"{bare}()", f"%.{bare}"),
    ).fetchall()
    seen: set[str] = set()
    cands: list[dict[str, Any]] = []
    for r in rows:
        node_obj = GraphStore.row_to_node(r)
        if node_obj.id in seen:
            continue
        if not _node_allowed_by_source(source, node_obj):
            continue
        if node_obj.file == EXTERNAL_FILE:
            continue
        seen.add(node_obj.id)
        cands.append(_candidate_dict(node_obj))
    cands.sort(key=lambda c: (c["file"] or "", c["line_start"] or 0, c["id"]))
    return cands


def _method_override_candidates(
    store: GraphStore,
    method_pk: int,
    *,
    source: SourcePolicy | None,
) -> list[dict[str, Any]]:
    row = store.conn.execute(
        "SELECT n.nhan, c.ma_nut_nguon AS owner_pk"
        " FROM nut n"
        " JOIN canh c ON c.ma_nut_dich = n.ma_nut"
        " WHERE n.ma_nut = ? AND n.loai_nut = 'method' AND c.loai_canh IN ('DEFINES', 'CONTAINS') LIMIT 1",
        (method_pk,),
    ).fetchone()
    if row is None:
        return []
    method_label = str(row["nhan"]).removesuffix("()")
    owner_pk = int(row["owner_pk"])
    rows = store.conn.execute(
        "SELECT m.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
        " FROM canh h"
        " JOIN canh d ON d.ma_nut_nguon = h.ma_nut_nguon AND d.loai_canh IN ('DEFINES', 'CONTAINS')"
        " JOIN nut m ON m.ma_nut = d.ma_nut_dich"
        " LEFT JOIN tep t ON t.ma_tep = m.ma_tep"
        " WHERE h.ma_nut_dich = ? AND h.loai_canh IN ('INHERITS', 'IMPLEMENTS')"
        " AND m.loai_nut = 'method' AND m.la_kiem_thu = 0"
        " AND (m.nhan = ? OR m.nhan = ?)",
        (owner_pk, method_label, f"{method_label}()"),
    ).fetchall()
    cands: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in rows:
        node_obj = GraphStore.row_to_node(r)
        if node_obj.id in seen or not _node_allowed_by_source(source, node_obj):
            continue
        seen.add(node_obj.id)
        cands.append(_candidate_dict(node_obj))
    cands.sort(key=lambda c: (c["file"] or "", c["line_start"] or 0, c["id"]))
    return cands


def _file_external_prefixes(store: GraphStore, file_rel: str | None) -> set[str]:
    if not file_rel or file_rel == EXTERNAL_FILE:
        return set()
    prefixes: set[str] = set()
    rows = store.conn.execute(
        "SELECT r.ten_tham_chieu"
        " FROM tham_chieu_chua_phan_giai r"
        " JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND r.loai_tham_chieu = 'IMPORTS' AND r.trang_thai = 'that_bai'",
        (file_rel,),
    ).fetchall()
    for (ref_name,) in rows:
        raw = str(ref_name or "").strip().strip("'\"")
        if not raw or raw.startswith("."):
            continue
        base = raw.lstrip("@").split("/", 1)[0].split(".", 1)[0]
        if base:
            prefixes.add(base)
            prefixes.add(raw)
    return prefixes


def _collect_trace_stop_boundaries(
    store: GraphStore,
    trace_bounds: list[TraceBoundary],
    step_info_by_pk: dict[int, tuple[int, int]],
    nodes_by_pk: dict[int, Any],
    *,
    effective_depth: int,
    source: SourcePolicy | None,
) -> tuple[list[dict[str, Any]], set[int], dict[int, Any]]:
    extra_pks = {tb.target_pk for tb in trace_bounds if tb.target_pk is not None and tb.target_pk not in nodes_by_pk}
    if extra_pks:
        sorted_extra = sorted(extra_pks)
        nodes_by_pk = {**nodes_by_pk, **dict(zip(sorted_extra, store.nodes_by_pk(sorted_extra), strict=True))}

    boundaries: list[dict[str, Any]] = []
    stopped_pks: set[int] = set()
    max_depth_groups: dict[tuple[int, int], list[TraceBoundary]] = defaultdict(list)

    for tb in trace_bounds:
        caller_obj = nodes_by_pk.get(tb.pk)
        if caller_obj is None or not _node_allowed_by_source(source, caller_obj):
            continue
        step_order, step_depth = step_info_by_pk.get(tb.pk, (0, tb.depth))
        if tb.reason == "cycle":
            target_obj = nodes_by_pk.get(tb.target_pk) if tb.target_pk is not None else None
            if target_obj is not None and not _node_allowed_by_source(source, target_obj):
                continue
            stopped_pks.add(tb.pk)
            boundaries.append({
                "reason": "cycle",
                "step_order": step_order,
                "depth": step_depth,
                "node_id": caller_obj.id,
                "node_label": caller_obj.label,
                "file": None if caller_obj.file == EXTERNAL_FILE else caller_obj.file,
                "target_id": target_obj.id if target_obj else None,
                "target_label": target_obj.label if target_obj else None,
                "line": tb.line,
                "col": None,
                "detail": (
                    f"Phát hiện chu trình quay lại {target_obj.label} tại dòng {tb.line}."
                    if target_obj and tb.line
                    else "Phát hiện chu trình quay lại nút tổ tiên trên đường thực thi."
                ),
                "candidates": [],
            })
        elif tb.reason == "max_depth":
            max_depth_groups[(tb.pk, step_depth)].append(tb)

    for (pk, step_depth), group in max_depth_groups.items():
        caller_obj = nodes_by_pk[pk]
        step_order, _ = step_info_by_pk.get(pk, (0, step_depth))
        cands: list[dict[str, Any]] = []
        seen_cands: set[str] = set()
        first_line: int | None = None
        for tb in group:
            if first_line is None and tb.line is not None:
                first_line = tb.line
            t_obj = nodes_by_pk.get(tb.target_pk) if tb.target_pk is not None else None
            if t_obj is not None and _node_allowed_by_source(source, t_obj) and t_obj.id not in seen_cands:
                seen_cands.add(t_obj.id)
                cands.append(_candidate_dict(t_obj))
        stopped_pks.add(pk)
        boundaries.append({
            "reason": "max_depth",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": caller_obj.id,
            "node_label": caller_obj.label,
            "file": None if caller_obj.file == EXTERNAL_FILE else caller_obj.file,
            "target_id": cands[0]["id"] if len(cands) == 1 else None,
            "target_label": cands[0]["label"] if len(cands) == 1 else None,
            "line": first_line,
            "col": None,
            "max_depth": effective_depth,
            "detail": f"Đạt giới hạn độ sâu max_depth={effective_depth} tại {caller_obj.label} (còn {len(cands)} đích kế tiếp).",
            "candidates": cands,
        })
    return boundaries, stopped_pks, nodes_by_pk


def _classify_failed_ref_boundary(
    store: GraphStore,
    node_obj: Any,
    node_file: str | None,
    step_order: int,
    step_depth: int,
    fref: sqlite3.Row,
    ext_prefixes: set[str],
    *,
    source: SourcePolicy | None,
) -> dict[str, Any] | None:
    ref_name = str(fref["ten_tham_chieu"])
    ref_type = str(fref["loai_tham_chieu"])
    rline = int(fref["dong"])
    rcol = int(fref["cot"])
    head_part = ref_name.split(".", 1)[0]
    if ref_type == "IMPORTS" or (head_part in ext_prefixes and "." in ref_name) or ref_name.startswith("package:"):
        return {
            "reason": "external_library",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": None,
            "target_label": ref_name,
            "line": rline,
            "col": rcol,
            "detail": f"Tham chiếu thư viện ngoài '{ref_name}' tại dòng {rline}.",
            "candidates": [],
        }
    if ref_type != "CALLS":
        return None
    if ref_name.startswith("await:") or "[" in ref_name:
        return {
            "reason": "dynamic_call",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": None,
            "target_label": ref_name,
            "line": rline,
            "col": rcol,
            "detail": f"Lời gọi động '{ref_name}' tại dòng {rline} không xác định tĩnh được đích.",
            "candidates": [],
        }
    cands = _lookup_polymorphic_candidates(store, ref_name, source=source)
    if len(cands) >= 2:
        return {
            "reason": "polymorphic_unresolved",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": None,
            "target_label": ref_name,
            "line": rline,
            "col": rcol,
            "detail": f"Lời gọi đa hình/mơ hồ '{ref_name}' có {len(cands)} ứng viên khả dĩ; giữ mở toàn bộ ứng viên.",
            "candidates": cands,
        }
    return {
        "reason": "dynamic_call",
        "step_order": step_order,
        "depth": step_depth,
        "node_id": node_obj.id,
        "node_label": node_obj.label,
        "file": node_file,
        "target_id": None,
        "target_label": ref_name,
        "line": rline,
        "col": rcol,
        "detail": f"Lời gọi động hoặc chưa phân giải '{ref_name}' tại dòng {rline}.",
        "candidates": cands,
    }


def _collect_node_stop_boundaries(
    store: GraphStore,
    pk: int,
    node_obj: Any,
    step_order: int,
    step_depth: int,
    *,
    adj: dict[int, list[tuple[int, int]]],
    stopped_pks: set[int],
    parse_err_by_file: dict[str, tuple[str, str | None]],
    ext_and_indirect: list[sqlite3.Row],
    resolved_lines: set[int],
    failed_refs: list[sqlite3.Row],
    ext_prefixes: set[str],
    inspector: _CallerSourceInspector | None,
    source: SourcePolicy | None,
) -> list[dict[str, Any]]:
    node_file = None if node_obj.file == EXTERNAL_FILE else node_obj.file
    if node_obj.file == EXTERNAL_FILE or node_obj.id.startswith("__ext__::"):
        stopped_pks.add(pk)
        return [{
            "reason": "external_library",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": None,
            "target_id": node_obj.id,
            "target_label": node_obj.label,
            "line": node_obj.line_start,
            "col": None,
            "detail": f"Đi vào thư viện/mô-đun ngoài dự án ({node_obj.label}).",
            "candidates": [],
        }]

    out: list[dict[str, Any]] = []
    if node_file and node_file in parse_err_by_file:
        err_kind, err_detail = parse_err_by_file[node_file]
        stopped_pks.add(pk)
        out.append({
            "reason": "parse_error",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": None,
            "target_label": None,
            "line": node_obj.line_start,
            "col": None,
            "detail": f"Tệp {node_file} có lỗi phân tích ({err_kind}): {err_detail or ''}".strip(),
            "candidates": [],
        })

    covered_lines = set(resolved_lines)
    for erow in ext_and_indirect:
        dst_file = erow["dst_file"]
        if source is not None and dst_file is not None and dst_file != EXTERNAL_FILE and not source.allows(str(dst_file)):
            continue
        eline = int(erow["dong_bang_chung"]) if erow["dong_bang_chung"] is not None else None
        ecol = int(erow["cot_bang_chung"]) if erow["cot_bang_chung"] is not None else None
        if eline is not None:
            covered_lines.add(eline)
        stopped_pks.add(pk)
        is_ext = erow["dst_file"] == EXTERNAL_FILE or str(erow["dst_id"]).startswith("__ext__::")
        out.append({
            "reason": "external_library" if is_ext else "dynamic_call",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": str(erow["dst_id"]),
            "target_label": str(erow["dst_label"]),
            "line": eline,
            "col": ecol,
            "detail": (
                f"Gọi ra thư viện ngoài {erow['dst_label']} tại dòng {eline}."
                if is_ext
                else f"Lời gọi gián tiếp/động ({erow['loai_con']}) tới {erow['dst_label']} tại dòng {eline}."
            ),
            "candidates": [],
        })

    for fref in failed_refs:
        covered_lines.add(int(fref["dong"]))
        item = _classify_failed_ref_boundary(
            store, node_obj, node_file, step_order, step_depth, fref, ext_prefixes, source=source,
        )
        if item is not None:
            stopped_pks.add(pk)
            out.append(item)

    if node_obj.kind == NodeKind.METHOD and not adj.get(pk):
        ov_cands = _method_override_candidates(store, pk, source=source)
        if len(ov_cands) >= 2:
            stopped_pks.add(pk)
            out.append({
                "reason": "polymorphic_unresolved",
                "step_order": step_order,
                "depth": step_depth,
                "node_id": node_obj.id,
                "node_label": node_obj.label,
                "file": node_file,
                "target_id": None,
                "target_label": node_obj.label,
                "line": node_obj.line_start,
                "col": None,
                "detail": f"Phương thức giao diện/trừu tượng {node_obj.label} có {len(ov_cands)} bản triển khai; không tự chọn 1 đích.",
                "candidates": ov_cands,
            })

    if inspector is not None and not adj.get(pk):
        ast_sites, rev_mismatch = inspector.all_sites_for_node(node_obj)
        if not rev_mismatch and ast_sites:
            for site in ast_sites:
                if site.line in covered_lines:
                    continue
                cname = (site.callee_name or "").strip()
                if not cname or cname in _BOUNDARY_BUILTIN_IGNORE or cname in ext_prefixes:
                    continue
                cands = _lookup_polymorphic_candidates(store, cname, source=source)
                stopped_pks.add(pk)
                out.append({
                    "reason": "dynamic_call",
                    "step_order": step_order,
                    "depth": step_depth,
                    "node_id": node_obj.id,
                    "node_label": node_obj.label,
                    "file": node_file,
                    "target_id": None,
                    "target_label": cname,
                    "line": site.line,
                    "col": site.col,
                    "detail": f"Lời gọi động '{cname}()' tại dòng {site.line}, cột {site.col} không có cạnh tĩnh.",
                    "candidates": cands,
                })

    if not adj.get(pk) and pk not in stopped_pks:
        out.append({
            "reason": "terminal_return",
            "step_order": step_order,
            "depth": step_depth,
            "node_id": node_obj.id,
            "node_label": node_obj.label,
            "file": node_file,
            "target_id": None,
            "target_label": None,
            "line": node_obj.line_end or node_obj.line_start,
            "col": None,
            "detail": f"Kết thúc nhánh thực thi tại {node_obj.label}.",
            "candidates": [],
        })
    return out


def _collect_flow_boundaries(
    store: GraphStore,
    steps: list[dict[str, Any]],
    step_pks: list[int],
    nodes_by_pk: dict[int, Any],
    adj: dict[int, list[tuple[int, int]]],
    trace_bounds: list[TraceBoundary],
    *,
    effective_depth: int,
    inspector: _CallerSourceInspector | None,
    source: SourcePolicy | None,
) -> list[dict[str, Any]]:
    """Tổng hợp đủ 7 lý do dừng biên (`cycle`, `dynamic_call`, `external_library`, `polymorphic_unresolved`, `parse_error`, `max_depth`, `terminal_return`)."""
    step_info_by_pk: dict[int, tuple[int, int]] = {}
    for s in steps:
        nid = s["node"]["id"]
        for pk, node_obj in nodes_by_pk.items():
            if node_obj.id == nid:
                step_info_by_pk.setdefault(pk, (int(s["order"]), int(s["depth"])))
                break

    boundaries, stopped_pks, nodes_by_pk = _collect_trace_stop_boundaries(
        store, trace_bounds, step_info_by_pk, nodes_by_pk,
        effective_depth=effective_depth, source=source,
    )

    unique_pks = sorted(set(step_pks))
    if not unique_pks:
        return boundaries
    marks = ",".join("?" * len(unique_pks))

    parse_err_by_file: dict[str, tuple[str, str | None]] = {}
    step_files = sorted({
        nodes_by_pk[pk].file
        for pk in unique_pks
        if pk in nodes_by_pk and nodes_by_pk[pk].file and nodes_by_pk[pk].file != EXTERNAL_FILE
    })
    if step_files:
        fmarks = ",".join("?" * len(step_files))
        for r in store.conn.execute(
            f"SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet FROM loi_phan_tich l"
            f" JOIN tep t ON t.ma_tep = l.ma_tep WHERE t.duong_dan_tuong_doi IN ({fmarks})"
            " ORDER BY l.ma_loi",
            step_files,
        ):
            parse_err_by_file.setdefault(str(r["duong_dan_tuong_doi"]), (str(r["loai"]), r["chi_tiet"]))

    ext_and_indirect: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for r in store.conn.execute(
        f"SELECT c.ma_nut_nguon, c.loai_canh, c.loai_con, c.dong_bang_chung, c.cot_bang_chung,"
        f" nd.id_nut AS dst_id, nd.nhan AS dst_label, td.duong_dan_tuong_doi AS dst_file"
        f" FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks})"
        " AND (c.loai_con IN ('graphify.indirect_call', 'indirect_call', 'dispatches_to')"
        " OR td.duong_dan_tuong_doi = ? OR nd.id_nut LIKE '__ext__::%')",
        [*unique_pks, EXTERNAL_FILE],
    ):
        dst_file = r["dst_file"]
        if source is not None and dst_file is not None and dst_file != EXTERNAL_FILE and not source.allows(str(dst_file)):
            continue
        ext_and_indirect[int(r["ma_nut_nguon"])].append(r)

    resolved_lines_by_pk: dict[int, set[int]] = defaultdict(set)
    for r in store.conn.execute(
        f"SELECT ma_nut_nguon, dong_bang_chung FROM canh"
        f" WHERE ma_nut_nguon IN ({marks}) AND loai_canh IN ('CALLS', 'HTTP_CALLS', 'HANDLES')"
        " AND dong_bang_chung IS NOT NULL",
        unique_pks,
    ):
        resolved_lines_by_pk[int(r["ma_nut_nguon"])].add(int(r["dong_bang_chung"]))

    failed_refs_by_pk: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for r in store.conn.execute(
        f"SELECT ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot"
        f" FROM tham_chieu_chua_phan_giai"
        f" WHERE ma_nut_nguon IN ({marks}) AND trang_thai = 'that_bai'"
        " ORDER BY dong ASC, cot ASC, ma_tc ASC",
        unique_pks,
    ):
        failed_refs_by_pk[int(r["ma_nut_nguon"])].append(r)

    ext_prefixes_cache: dict[str, set[str]] = {}
    for pk in unique_pks:
        node_obj = nodes_by_pk.get(pk)
        if node_obj is None or not _node_allowed_by_source(source, node_obj):
            continue
        step_order, step_depth = step_info_by_pk.get(pk, (0, 0))
        node_file = None if node_obj.file == EXTERNAL_FILE else node_obj.file
        if node_file and node_file not in ext_prefixes_cache:
            ext_prefixes_cache[node_file] = _file_external_prefixes(store, node_file)
        boundaries.extend(_collect_node_stop_boundaries(
            store,
            pk,
            node_obj,
            step_order,
            step_depth,
            adj=adj,
            stopped_pks=stopped_pks,
            parse_err_by_file=parse_err_by_file,
            ext_and_indirect=ext_and_indirect.get(pk, []),
            resolved_lines=resolved_lines_by_pk.get(pk, set()),
            failed_refs=failed_refs_by_pk.get(pk, []),
            ext_prefixes=ext_prefixes_cache.get(node_file or "", set()),
            inspector=inspector,
            source=source,
        ))

    boundaries.sort(key=lambda b: (int(b["step_order"]), str(b["reason"]), int(b["line"] or 0), str(b["target_id"] or "")))
    return boundaries


def _summarize_flow_guards_and_effects(
    out: dict[str, Any],
    steps: list[dict[str, Any]],
    *,
    include_guards: bool,
    include_effects: bool,
    missing_reasons: list[dict[str, Any]],
) -> None:
    if include_guards:
        branches_map: dict[str, dict[str, Any]] = {}
        parallel_map: dict[str, dict[str, Any]] = {}
        for s in steps:
            s_ord = int(s["order"])
            nid = s["node"]["id"]
            label = s.get("display_label") or s["node"]["label"]
            sites = s.get("call_sites") or [s]
            for site in sites:
                expr = site.get("guard_expression")
                if expr:
                    b = branches_map.setdefault(
                        expr,
                        {
                            "guard_expression": expr,
                            "guards": list(site.get("guards") or []),
                            "step_orders": [],
                            "lines": [],
                        },
                    )
                    if s_ord not in b["step_orders"]:
                        b["step_orders"].append(s_ord)
                    ln = site.get("line")
                    if ln is not None and ln not in b["lines"]:
                        b["lines"].append(ln)
                pg = site.get("parallel_group")
                if isinstance(pg, dict) and pg.get("group_id"):
                    gid = str(pg["group_id"])
                    group = parallel_map.setdefault(
                        gid,
                        {
                            **pg,
                            "ordered": False,
                            "members": [],
                        },
                    )
                    if not any(m["step_order"] == s_ord and m["line"] == site.get("line") for m in group["members"]):
                        group["members"].append({
                            "step_order": s_ord,
                            "node_id": nid,
                            "label": label,
                            "line": site.get("line"),
                        })
        out["branches"] = list(branches_map.values())
        out["parallel_groups"] = list(parallel_map.values())
        if missing_reasons:
            out["missing_reasons"] = missing_reasons

    if include_effects:
        eff_items: list[dict[str, Any]] = []
        seen_eff: set[tuple[int, int | None, str, str]] = set()
        for s in steps:
            s_ord = int(s["order"])
            nid = s["node"]["id"]
            label = s.get("display_label") or s["node"]["label"]
            file_rel = s.get("caller_file") or s["node"].get("file")
            for eff in s.get("effects") or []:
                key = (s_ord, eff.get("line"), str(eff.get("category") or ""), str(eff.get("detail") or ""))
                if key in seen_eff:
                    continue
                seen_eff.add(key)
                eff_items.append({
                    "step_order": s_ord,
                    "node_id": nid,
                    "label": label,
                    "file": file_rel,
                    **eff,
                })
        out["effects"] = eff_items


FlowView = Literal["bfs", "code_order", "cross_service", "motifs", "runtime_diff"]


def _normalize_run_ids(run_id: str | None, run_ids: list[str] | None) -> list[str] | None:
    if run_ids is not None:
        cleaned = [r.strip() for r in run_ids if r and r.strip()]
        return cleaned or None
    if run_id is not None and run_id.strip():
        return [run_id.strip()]
    return None


def _json_safe_run_summary(
    store: GraphStore,
    *,
    run_ids: list[str] | None,
    source: SourcePolicy | None,
) -> dict[str, dict[str, Any]]:
    from nexgraph_engine.analysis.flows.runtime_diff import summarize_call_counts_by_run

    raw = summarize_call_counts_by_run(store, source_policy=source)
    selected = set(run_ids) if run_ids is not None else None
    out: dict[str, dict[str, Any]] = {}
    for rid, info in raw.items():
        if selected is not None and rid not in selected:
            continue
        out[rid] = {
            "format": info["format"],
            "signal_type": info["signal_type"],
            "calls_status": info["calls_status"],
            "call_counts": [
                {"source_node_id": src, "target_node_id": dst, "count": cnt}
                for (src, dst), cnt in sorted(info["call_counts"].items())
            ],
            "coverage_lines": info["coverage_lines"],
            "other_observations": info["other_observations"],
        }
    return out


def _attach_flow_runtime(
    out: dict[str, Any],
    store: GraphStore,
    *,
    root: Path | None,
    flow_id: int | None,
    run_id: str | None,
    run_ids: list[str] | None,
    source: SourcePolicy | None,
) -> dict[str, Any]:
    from nexgraph_engine.analysis.flows.runtime_diff import compute_runtime_diff, get_run_observations

    eff_run_ids = _normalize_run_ids(run_id, run_ids)
    steps = out.get("steps") or []
    step_node_ids = {s["node"]["id"] for s in steps if isinstance(s.get("node"), dict) and s["node"].get("id")}
    step_files = {
        s["node"].get("file")
        for s in steps
        if isinstance(s.get("node"), dict) and s["node"].get("file") and s["node"].get("file") != EXTERNAL_FILE
    }
    all_obs = get_run_observations(store, run_ids=eff_run_ids, source_policy=source)
    if step_node_ids or step_files:
        flow_obs = [
            obs for obs in all_obs
            if obs.get("source_node_id") in step_node_ids
            or obs.get("target_node_id") in step_node_ids
            or obs.get("file") in step_files
        ]
    else:
        flow_obs = all_obs
    runs_summary = _json_safe_run_summary(store, run_ids=eff_run_ids, source=source)
    runtime_block: dict[str, Any] = {
        "run_ids": sorted(runs_summary) if eff_run_ids is None else eff_run_ids,
        "observations": flow_obs,
        "runs": runs_summary,
    }
    if root is not None:
        eff_fid = flow_id if (flow_id is not None and flow_id > 0) else None
        runtime_block["diff"] = compute_runtime_diff(
            store,
            root,
            run_ids=eff_run_ids,
            flow_id=eff_fid,
            source_policy=source,
        )
    out["runtime"] = runtime_block
    return out


def _resolve_flow_id_from_entry(store: GraphStore, entry: str) -> int | None:
    try:
        epk = store.pk_of(entry)
    except KeyError as exc:
        raise ApiError(404, "unknown_node", f"Không có nút {entry}") from exc
    row = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_nut_vao = ? LIMIT 1", (epk,)).fetchone()
    return int(row[0]) if row is not None else None


def _motifs_flow_json(
    store: GraphStore,
    *,
    flow_id: int | None = None,
    entry: str | None = None,
    compare: int | None = None,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    from nexgraph_engine.analysis.flows.motifs import compare_flow_motifs, find_shared_motifs_for_flow

    eff_flow_id = flow_id
    if eff_flow_id is None and entry is not None:
        eff_flow_id = _resolve_flow_id_from_entry(store, entry)
    if eff_flow_id is None:
        raise ApiError(400, "bad_param", "Cần flow_id cho view='motifs'")
    if compare is not None:
        if isinstance(compare, bool) or int(compare) < 1:
            raise ApiError(400, "bad_param", "compare phải là số nguyên >= 1")
        return compare_flow_motifs(store, eff_flow_id, int(compare), root=root, source=source)
    return find_shared_motifs_for_flow(store, eff_flow_id, root=root, source=source)


def _runtime_diff_flow_json(
    store: GraphStore,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    flow_id: int | None = None,
    entry: str | None = None,
    run_id: str | None = None,
    run_ids: list[str] | None = None,
) -> dict[str, Any]:
    from nexgraph_engine.analysis.flows.runtime_diff import compute_runtime_diff

    if root is None:
        raise ApiError(400, "bad_param", "Cần đường dẫn gốc dự án cho view='runtime_diff'")
    eff_flow_id = flow_id
    if eff_flow_id is not None:
        row = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_luong = ?", (eff_flow_id,)).fetchone()
        if not row:
            raise ApiError(404, "unknown_flow", f"Không có luồng {eff_flow_id}")
    elif entry is not None:
        eff_flow_id = _resolve_flow_id_from_entry(store, entry)
    eff_run_ids = _normalize_run_ids(run_id, run_ids)
    return compute_runtime_diff(
        store,
        root,
        run_ids=eff_run_ids,
        flow_id=eff_flow_id,
        source_policy=source,
    )


def flow_json(
    store: GraphStore,
    flow_id: int,
    *,
    root: Path | None = None,
    view: FlowView = "bfs",
    include_boundaries: bool = False,
    depth: int | None = None,
    source: SourcePolicy | None = None,
    include_guards: bool = False,
    include_effects: bool = False,
    include_runtime: bool = False,
    run_id: str | None = None,
    run_ids: list[str] | None = None,
    compare: int | None = None,
) -> dict[str, Any]:
    """Chi tiết một luồng cùng danh sách các bước (hỗ trợ `view='code_order'|'cross_service'|'motifs'|'runtime_diff'`, `include_boundaries`, `depth`, `include_guards`, `include_effects`, `include_runtime`)."""
    if view == "cross_service":
        return cross_service_flow_json(store, root=root, source=source, flow_id=flow_id)
    if view == "motifs":
        return _motifs_flow_json(store, flow_id=flow_id, compare=compare, root=root, source=source)
    if view == "runtime_diff":
        return _runtime_diff_flow_json(
            store, root=root, source=source, flow_id=flow_id, run_id=run_id, run_ids=run_ids,
        )
    _validate_flow_options(view, depth)
    row = store.conn.execute("SELECT * FROM luong WHERE ma_luong = ?", (flow_id,)).fetchone()
    if not row:
        raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
    entry_node_check = store.nodes_by_pk([row["ma_nut_vao"]])[0]
    if source is not None and entry_node_check.file and entry_node_check.file != EXTERNAL_FILE and not source.allows(entry_node_check.file):
        raise protected_source()

    if depth is not None:
        entry_node = store.nodes_by_pk([row["ma_nut_vao"]])[0]
        traced = trace_from_json(
            store,
            entry_node.id,
            include_http=True,
            root=root,
            view=view,
            include_boundaries=include_boundaries,
            depth=depth,
            source=source,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            run_ids=run_ids,
        )
        traced["flow"] = {
            **traced["flow"],
            "id": row["ma_luong"],
            "name": row["ten"],
            "kind": row["loai_vao"],
            "detail": row["mo_ta_vao"],
        }
        return traced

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
    all_pks = sorted(set(node_pks) | set(caller_pks))
    nodes_by_pk = dict(zip(all_pks, store.nodes_by_pk(all_pks), strict=True)) if all_pks else {}
    owners = _owners_by_pk(store.conn, all_pks)
    edge_meta = _step_edge_meta(
        store.conn,
        [(int(r["ma_nut_goi"]), int(r["ma_nut"])) for r in step_rows if r["ma_nut_goi"] is not None],
    )
    inspector_files = {f for pk in all_pks if pk in nodes_by_pk and (f := nodes_by_pk[pk].file) is not None}
    inspector = _CallerSourceInspector(store, root, inspector_files, source=source) if root is not None else None

    steps: list[dict[str, Any]] = []
    step_pairs: list[tuple[int, int | None, int]] = []
    missing_reasons: list[dict[str, Any]] = []
    for r in step_rows:
        cpk = int(r["ma_nut_goi"]) if r["ma_nut_goi"] is not None else None
        npk = int(r["ma_nut"])
        node_obj = nodes_by_pk[npk]
        if source is not None and node_obj.file and node_obj.file != EXTERNAL_FILE and not source.allows(node_obj.file):
            continue
        caller_obj = nodes_by_pk.get(cpk) if cpk is not None else None
        caller_blocked = (
            source is not None
            and caller_obj is not None
            and caller_obj.file is not None
            and caller_obj.file != EXTERNAL_FILE
            and not source.allows(caller_obj.file)
        )
        if caller_blocked:
            caller_obj = None
            cpk = None
        em = edge_meta.get((cpk, npk)) if cpk is not None else None
        call_sites = None
        rev_mismatch = False
        step_missing_reason: str | None = None
        if inspector is not None and cpk is not None:
            call_sites, rev_mismatch = inspector.step_sites(
                caller_obj,
                node_obj,
                em,
                include_guards=include_guards,
                include_effects=include_effects,
            )
            if include_guards or include_effects:
                mr = inspector.file_missing_reason(caller_obj.file if caller_obj is not None else None)
                if mr is not None:
                    step_missing_reason = mr[0]
                    missing_reasons.append({
                        "step_order": int(r["thu_tu"]),
                        "file": caller_obj.file if caller_obj is not None else None,
                        "reason": mr[0],
                        "detail": mr[1],
                    })
        elif (include_guards or include_effects) and cpk is not None and root is None:
            step_missing_reason = "source_unavailable"
            missing_reasons.append({
                "step_order": int(r["thu_tu"]),
                "file": caller_obj.file if caller_obj is not None else None,
                "reason": "source_unavailable",
                "detail": "Không có đường dẫn gốc dự án để đọc AST tại chỗ.",
            })
        step_pairs.append((int(r["thu_tu"]), cpk, npk))
        steps.append(
            _step_payload(
                order=r["thu_tu"],
                depth=r["do_sau"],
                node_obj=node_obj,
                display_label=_display_label(node_obj.label, owners.get(npk)),
                caller_id=None if caller_blocked else r["caller_id"],
                caller_label=(
                    _display_label(r["caller_nhan"], owners.get(cpk))
                    if (not caller_blocked and r["caller_nhan"] and cpk is not None)
                    else None
                ),
                caller_file=caller_obj.file if caller_obj is not None else None,
                line=None if caller_blocked else r["dong_bang_chung"],
                edge_meta=em,
                call_sites=call_sites,
                revision_mismatch=rev_mismatch,
                include_guards=include_guards,
                include_effects=include_effects,
                missing_reason=step_missing_reason,
            )
        )

    out: dict[str, Any] = {
        "flow": summary,
        "steps": steps,
    }
    effective_view = view if view == "code_order" else ("code_order" if missing_reasons and include_guards else view)
    if effective_view == "code_order":
        ordered_sites, any_mismatch = _build_code_order_call_sites(
            store,
            steps,
            step_pairs,
            nodes_by_pk,
            edge_meta,
            has_inspector=inspector is not None,
            source=source,
            inspector=inspector,
        )
        out["view"] = "code_order"
        out["call_sites"] = ordered_sites
        if any_mismatch:
            out["revision_mismatch"] = True
    if include_guards or include_effects:
        _summarize_flow_guards_and_effects(
            out,
            steps,
            include_guards=include_guards,
            include_effects=include_effects,
            missing_reasons=missing_reasons,
        )
    if include_boundaries:
        adj = load_adjacency(store.conn, include_http=True)
        _, _, trace_bounds = trace_with_boundaries(adj, int(row["ma_nut_vao"]), max_depth=MAX_DEPTH)
        out["boundaries"] = _collect_flow_boundaries(
            store,
            steps,
            node_pks,
            nodes_by_pk,
            adj,
            trace_bounds,
            effective_depth=MAX_DEPTH,
            inspector=inspector,
            source=source,
        )
    if include_runtime or run_id is not None or run_ids is not None:
        _attach_flow_runtime(
            out, store, root=root, flow_id=flow_id, run_id=run_id, run_ids=run_ids, source=source,
        )
    return out


def _is_node_blocked(node_obj: Any, source: SourcePolicy | None) -> bool:
    return bool(
        source is not None
        and node_obj is not None
        and node_obj.file
        and node_obj.file != EXTERNAL_FILE
        and not source.allows(node_obj.file)
    )


def _collect_trace_steps(
    raw_steps: list[Any],
    nodes_map: dict[int, Any],
    owners: dict[int, str],
    edge_meta: dict[tuple[int, int], Any],
    *,
    inspector: _CallerSourceInspector | None,
    root: Path | None,
    source: SourcePolicy | None,
    include_guards: bool,
    include_effects: bool,
) -> tuple[list[dict[str, Any]], list[tuple[int, int | None, int]], list[dict[str, Any]]]:
    steps: list[dict[str, Any]] = []
    step_pairs: list[tuple[int, int | None, int]] = []
    missing_reasons: list[dict[str, Any]] = []
    for idx, s in enumerate(raw_steps):
        node_obj = nodes_map[s.pk]
        if _is_node_blocked(node_obj, source):
            continue
        caller_obj = nodes_map.get(s.caller_pk) if s.caller_pk is not None else None
        eff_caller_pk = s.caller_pk
        caller_blocked = _is_node_blocked(caller_obj, source)
        if caller_blocked:
            caller_obj = None
            eff_caller_pk = None
        em = edge_meta.get((eff_caller_pk, s.pk)) if eff_caller_pk is not None else None
        call_sites = None
        rev_mismatch = False
        step_missing_reason: str | None = None
        if inspector is not None and eff_caller_pk is not None:
            call_sites, rev_mismatch = inspector.step_sites(
                caller_obj,
                node_obj,
                em,
                include_guards=include_guards,
                include_effects=include_effects,
            )
            if include_guards or include_effects:
                mr = inspector.file_missing_reason(caller_obj.file if caller_obj is not None else None)
                if mr is not None:
                    step_missing_reason = mr[0]
                    missing_reasons.append({
                        "step_order": idx,
                        "file": caller_obj.file if caller_obj is not None else None,
                        "reason": mr[0],
                        "detail": mr[1],
                    })
        elif (include_guards or include_effects) and eff_caller_pk is not None and root is None:
            step_missing_reason = "source_unavailable"
            missing_reasons.append({
                "step_order": idx,
                "file": caller_obj.file if caller_obj is not None else None,
                "reason": "source_unavailable",
                "detail": "Không có đường dẫn gốc dự án để đọc AST tại chỗ.",
            })
        step_pairs.append((idx, eff_caller_pk, s.pk))
        steps.append(
            _step_payload(
                order=idx,
                depth=s.depth,
                node_obj=node_obj,
                display_label=_display_label(node_obj.label, owners.get(s.pk)),
                caller_id=caller_obj.id if caller_obj is not None else None,
                caller_label=(
                    _display_label(caller_obj.label, owners.get(eff_caller_pk))
                    if caller_obj is not None and eff_caller_pk is not None
                    else None
                ),
                caller_file=caller_obj.file if caller_obj is not None else None,
                line=None if caller_blocked else s.line,
                edge_meta=em,
                call_sites=call_sites,
                revision_mismatch=rev_mismatch,
                include_guards=include_guards,
                include_effects=include_effects,
                missing_reason=step_missing_reason,
            )
        )
    return steps, step_pairs, missing_reasons


def trace_from_json(
    store: GraphStore,
    node_id: str,
    *,
    include_http: bool = True,
    root: Path | None = None,
    view: FlowView = "bfs",
    include_boundaries: bool = False,
    depth: int | None = None,
    source: SourcePolicy | None = None,
    include_guards: bool = False,
    include_effects: bool = False,
    include_runtime: bool = False,
    run_id: str | None = None,
    run_ids: list[str] | None = None,
    compare: int | None = None,
) -> dict[str, Any]:
    """Lấy chi tiết luồng từ một điểm vào hoặc dựng luồng trực tiếp từ nút bất kỳ."""
    if view == "cross_service":
        return cross_service_flow_json(store, root=root, source=source, entry=node_id)
    if view == "motifs":
        return _motifs_flow_json(store, entry=node_id, compare=compare, root=root, source=source)
    if view == "runtime_diff":
        return _runtime_diff_flow_json(
            store, root=root, source=source, entry=node_id, run_id=run_id, run_ids=run_ids,
        )
    _validate_flow_options(view, depth)
    try:
        node_pk = store.pk_of(node_id)
    except KeyError as exc:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}") from exc

    # 1. Đã có trong bảng luong (chỉ tái dùng khi `include_http=True` và không tuỳ chỉnh `depth`)
    if include_http and depth is None:
        existing = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_nut_vao = ?", (node_pk,)).fetchone()
        if existing:
            return flow_json(
                store,
                existing[0],
                root=root,
                view=view,
                include_boundaries=include_boundaries,
                source=source,
                include_guards=include_guards,
                include_effects=include_effects,
                include_runtime=include_runtime,
                run_id=run_id,
                run_ids=run_ids,
                compare=compare,
            )

    # 2. Dựng trực tiếp tại chỗ
    effective_depth = int(depth) if depth is not None else MAX_DEPTH
    adj = load_adjacency(store.conn, include_http=include_http)
    raw_steps, cut, trace_bounds = trace_with_boundaries(adj, node_pk, max_depth=effective_depth)
    if any(tb.reason == "max_depth" for tb in trace_bounds):
        cut = True
    target_node = store.nodes_by_pk([node_pk])[0]
    if _is_node_blocked(target_node, source):
        raise protected_source()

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
    inspector_files = {f for pk in all_needed_pks if pk in nodes_map and (f := nodes_map[pk].file) is not None}
    inspector = _CallerSourceInspector(store, root, inspector_files, source=source) if root is not None else None

    steps, step_pairs, missing_reasons = _collect_trace_steps(
        raw_steps,
        nodes_map,
        owners,
        edge_meta,
        inspector=inspector,
        root=root,
        source=source,
        include_guards=include_guards,
        include_effects=include_effects,
    )

    out: dict[str, Any] = {
        "flow": summary,
        "steps": steps,
    }
    effective_view = view if view == "code_order" else ("code_order" if missing_reasons and include_guards else view)
    if effective_view == "code_order":
        ordered_sites, any_mismatch = _build_code_order_call_sites(
            store,
            steps,
            step_pairs,
            nodes_map,
            edge_meta,
            has_inspector=inspector is not None,
            source=source,
            inspector=inspector,
        )
        out["view"] = "code_order"
        out["call_sites"] = ordered_sites
        if any_mismatch:
            out["revision_mismatch"] = True
    if include_guards or include_effects:
        _summarize_flow_guards_and_effects(
            out,
            steps,
            include_guards=include_guards,
            include_effects=include_effects,
            missing_reasons=missing_reasons,
        )
    if include_boundaries:
        out["boundaries"] = _collect_flow_boundaries(
            store,
            steps,
            step_pks,
            nodes_map,
            adj,
            trace_bounds,
            effective_depth=effective_depth,
            inspector=inspector,
            source=source,
        )
    if include_runtime or run_id is not None or run_ids is not None:
        _attach_flow_runtime(
            out, store, root=root, flow_id=None, run_id=run_id, run_ids=run_ids, source=source,
        )
    return out


def cross_service_flow_json(
    store: GraphStore,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    flow_id: int | None = None,
    entry: str | None = None,
) -> dict[str, Any]:
    """Truy vết 6 loại kênh xuyên tiến trình (`G025 E03`), tuân thủ `SourcePolicy`."""
    from nexgraph_engine.indexing.cross_layer.channel_linker import extract_cross_service_channels

    if flow_id is not None:
        row = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_luong = ?", (flow_id,)).fetchone()
        if not row:
            raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
    if entry is not None:
        try:
            store.pk_of(entry)
        except KeyError as exc:
            raise ApiError(404, "unknown_node", f"Không có nút {entry}") from exc
    if root is None:
        raise ApiError(400, "bad_param", "Cần đường dẫn gốc dự án cho view='cross_service'")
    return extract_cross_service_channels(store, root, keep_file=source.allows if source else None)


def trace_flow_data(
    store: GraphStore,
    *,
    flow_id: int | None = None,
    entry: str | None = None,
    include_http: bool = True,
    root: Path | None = None,
    view: FlowView = "bfs",
    include_boundaries: bool = False,
    depth: int | None = None,
    source: SourcePolicy | None = None,
    include_guards: bool = False,
    include_effects: bool = False,
    include_runtime: bool = False,
    run_id: str | None = None,
    run_ids: list[str] | None = None,
    compare: int | None = None,
) -> dict[str, Any]:
    """Điểm vào thống nhất cho `M2.1-int`, `M3.1-int` & `M3.2-int` (`trace_flow` MCP/HTTP) hỗ trợ `include_guards`, `include_effects`, `include_runtime`, `motifs`, `runtime_diff` và `cross_service`."""
    if view == "cross_service":
        if flow_id is not None and entry is not None:
            raise ApiError(400, "bad_param", "Chỉ truyền tối đa một trong hai: flow_id hoặc entry")
        return cross_service_flow_json(store, root=root, source=source, flow_id=flow_id, entry=entry)
    if view == "motifs":
        if flow_id is not None and entry is not None:
            raise ApiError(400, "bad_param", "Chỉ truyền tối đa một trong hai: flow_id hoặc entry")
        return _motifs_flow_json(
            store, flow_id=flow_id, entry=entry, compare=compare, root=root, source=source,
        )
    if view == "runtime_diff":
        if flow_id is not None and entry is not None:
            raise ApiError(400, "bad_param", "Chỉ truyền tối đa một trong hai: flow_id hoặc entry")
        return _runtime_diff_flow_json(
            store, root=root, source=source, flow_id=flow_id, entry=entry, run_id=run_id, run_ids=run_ids,
        )
    if flow_id is not None:
        return flow_json(
            store,
            flow_id,
            root=root,
            view=view,
            include_boundaries=include_boundaries,
            depth=depth,
            source=source,
            include_guards=include_guards,
            include_effects=include_effects,
            include_runtime=include_runtime,
            run_id=run_id,
            run_ids=run_ids,
            compare=compare,
        )
    if entry is None:
        raise ApiError(400, "bad_param", "Phải truyền flow_id hoặc entry")
    return trace_from_json(
        store,
        entry,
        include_http=include_http,
        root=root,
        view=view,
        include_boundaries=include_boundaries,
        depth=depth,
        source=source,
        include_guards=include_guards,
        include_effects=include_effects,
        include_runtime=include_runtime,
        run_id=run_id,
        run_ids=run_ids,
        compare=compare,
    )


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
