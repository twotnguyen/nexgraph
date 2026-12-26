"""Hình dạng JSON v1 dùng chung giữa route HTTP và tool MCP.

Module thuần tuý của tầng domain: không import FastAPI, không import `api.routes_*`.
Route chỉ bọc các hàm này bằng `open_store`, còn MCP gọi trực tiếp (ADR 0002).
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from nexgraph_engine.analysis.arch.builder import UnknownBlock, build_view, synced_community_names
from nexgraph_engine.analysis.arch.evidence import evidence_items
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.docs.text import doc_text
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.core.ids import EXTERNAL_FILE, is_valid_sha256
from nexgraph_engine.indexing.index.extra_sources import is_source_language, is_source_path
from nexgraph_engine.indexing.index.discovery import (
    CONFIG_LANGUAGES,
    DOC_LANGUAGES,
    FULL_SUPPORT,
    discover,
    language_of,
    sha256_file,
    source_path,
)
from nexgraph_engine.analysis.query.ast_search import _SgRoot as _AST_SG_ROOT, lang_for_path
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.project_files import grep as project_grep, read_source_text
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source, safe_project_path
from nexgraph_engine.core.text.fusion import compound_match_boost, hub_bias_penalty
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.core.text.terms import NO_MATCH_SUGGESTION, has_words
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import edge_json as _edge_json_base
from nexgraph_engine.storage.store.json_v1 import node_json as _node_json_base
from nexgraph_engine.storage.store.models import Hyperedge, Node, StoredEdge
from nexgraph_engine.storage.store.search import build_match_query, search

MAX_CODE_LINES = 2000
MAX_CODE_FILE_BYTES = 2 * 1024 * 1024  # 2 MB — chặn OOM khi đọc tệp quá lớn qua /code (ENG-06)
CONVERTED_LANGUAGES = ("docx", "xlsx", "pdf", "html")  # HTML index qua bản Markdown: đọc lại cùng bản để khớp dòng


def node_json(n: Node) -> dict:
    """JSON v1 của nút kèm `community_id`/`community_label` (None ở tầng không có store).

    Giữ nguyên khoá cũ `community` của `json_v1`; các hàm có `store` điền cộng đồng thật
    qua `_node_dicts` (từ `ma_khoi` + `synced_community_names`, tôn trọng `nhan_cum`).
    """
    return {**_node_json_base(n), "community_id": None, "community_label": None}


def edge_json(se: StoredEdge) -> dict:
    """JSON v1 của cạnh; `call_order`/`control_label` do `json_v1` phát, chỉ bổ sung khi thiếu."""
    out = _edge_json_base(se)
    out.setdefault("call_order", se.edge.call_order)
    out.setdefault("control_label", se.edge.control_label)
    return out


def sanitize_node_display(d: dict[str, Any]) -> dict[str, Any]:
    """Thoát ký tự điều khiển / Bidi / zero-width / variation selectors trên tên hiển thị nút.

    Giữ nguyên `id` và `file` để mọi tra cứu SQLite tiếp theo vẫn khớp bản ghi thật.
    """
    for key in ("label", "qualified_name", "community_label"):
        val = d.get(key)
        if isinstance(val, str):
            d[key] = escape_display_identifier(val)
    return d


def _node_dicts(
    store: GraphStore,
    nodes: list[Node],
    source: SourcePolicy | None = None,
    *,
    sanitize: bool | None = None,
) -> list[dict]:
    """`node_json` cho cả danh sách, điền `community_id`/`community_label` thật từ `ma_khoi`.

    Khi có `source`: cộng đồng chứa tệp bị chính sách loại thì che nhãn thành None
    (khán giả model không thấy tên cụm dựng từ nguồn bị loại).
    """
    members: dict[str, int] = {}
    for nid, cid in store.conn.execute("SELECT id_nut, ma_khoi FROM nut WHERE ma_khoi IS NOT NULL"):
        members[nid] = int(cid)
    names = synced_community_names(store.conn) if members else {}
    masked: set[int] = set()
    if source is not None:
        for cid in set(members.values()):
            paths = [r[0] for r in store.conn.execute(
                "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.ma_khoi = ?", (cid,))]
            if any(not source.allows(p) for p in paths):
                masked.add(cid)
    do_sanitize = (source is not None) if sanitize is None else sanitize
    out: list[dict] = []
    for n in nodes:
        d = node_json(n)
        cid = members.get(n.id)
        d["community_id"] = cid
        d["community_label"] = names.get(cid) if cid is not None and cid not in masked else None
        if do_sanitize:
            sanitize_node_display(d)
        out.append(d)
    return out


node_dicts = _node_dicts


def hyperedge_json(
    he: Hyperedge,
    *,
    nguon: str | None = None,
    member_roles: dict[str, str | None] | None = None,
    members: list[dict[str, Any]] | None = None,
) -> dict:
    """Hình dạng JSON v1 cho một siêu cạnh (`sieu_canh`, schema v10/v13) giữ nguyên cấu trúc nhiều thành viên."""
    effective_nguon = nguon if nguon is not None else he.origin.value
    roles = member_roles or {}
    if members is not None:
        member_items = [dict(m) for m in members]
    else:
        member_items = [{"node_id": nid, "vai_tro": roles.get(nid)} for nid in he.nodes]
    return {
        "id": he.id,
        "label": he.label,
        "relation": he.relation,
        "nodes": list(he.nodes),
        "confidence": he.confidence.value,
        "confidence_score": he.confidence_score,
        "origin": he.origin.value,
        "nguon": effective_nguon,
        "members": member_items,
        "inferred": he.origin.value == "llm" or he.confidence.value != "EXTRACTED",
        "rationale": he.rationale,
        "file": he.file,
    }


_ERROR_PHASE_AND_REMEDIATION: dict[str, tuple[str, str]] = {
    "parse_partial": (
        "ast",
        "Kiểm tra và sửa lỗi cú pháp tại dòng được báo, sau đó lập chỉ mục lại.",
    ),
    "parse_unusable": (
        "ast",
        "Tệp không phân tích được cú pháp; kiểm tra mã hoá UTF-8 và lỗi cú pháp đầu tệp.",
    ),
    "read": (
        "read",
        "Kiểm tra quyền đọc tệp và đường dẫn trên đĩa.",
    ),
    "extract": (
        "extract",
        "Kiểm tra cấu trúc tệp hoặc chạy lại lập chỉ mục đầy đủ.",
    ),
    "oversized": (
        "discovery",
        "Tệp vượt giới hạn kích thước; tách nhỏ tệp hoặc loại trừ nếu là tệp sinh tự động.",
    ),
}
_FAILED_ERROR_KINDS = frozenset({"read", "extract", "parse_unusable", "oversized"})
_MAX_ERROR_ITEMS = 100
_MAX_UNMAPPED_FILES = 200


def _parse_chi_tiet(chi_tiet: str | None) -> tuple[int | None, int | None, str | None, str | None]:
    """Đọc `loi_phan_tich.chi_tiet` (JSON mới hoặc chuỗi văn bản cũ); trả `(error_line, symbols, phase, message)`."""
    if not chi_tiet:
        return None, None, None, None
    raw = chi_tiet.strip()
    if not raw:
        return None, None, None, None
    error_line: int | None = None
    symbols_extracted: int | None = None
    phase: str | None = None
    message: str | None = None
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            raw_line = parsed.get("error_line")
            if isinstance(raw_line, int) and not isinstance(raw_line, bool) and raw_line >= 1:
                error_line = raw_line
            raw_syms = parsed.get("symbols_extracted")
            if isinstance(raw_syms, int) and not isinstance(raw_syms, bool) and raw_syms >= 0:
                symbols_extracted = raw_syms
            raw_phase = parsed.get("phase")
            if isinstance(raw_phase, str) and raw_phase.strip():
                phase = raw_phase.strip()
            raw_msg = parsed.get("message")
            if isinstance(raw_msg, str) and raw_msg.strip():
                message = raw_msg.strip()
    if error_line is None:
        m = re.search(r"(?:dòng|line)\s+(\d+)", raw, re.IGNORECASE)
        if m:
            error_line = int(m.group(1))
        elif raw.isdigit():
            error_line = int(raw)
    if message is None:
        message = raw
    return error_line, symbols_extracted, phase, message


def _partial_payload(
    store: GraphStore,
    rel_path: str,
    chi_tiet: str | None,
    sym_count_cache: dict[str, int] | None = None,
) -> dict[str, Any]:
    error_line, symbols_extracted, _phase, _message = _parse_chi_tiet(chi_tiet)
    if symbols_extracted is None:
        if sym_count_cache is not None and rel_path in sym_count_cache:
            symbols_extracted = sym_count_cache[rel_path]
        else:
            row = store.conn.execute(
                "SELECT count(*) FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'file'",
                (rel_path,),
            ).fetchone()
            symbols_extracted = int(row[0]) if row else 0
    if error_line is not None:
        warning = (
            f"Tệp trích xuất một phần (lỗi cú pháp tại dòng {error_line}; "
            f"đã trích {symbols_extracted} ký hiệu)."
        )
    else:
        warning = f"Tệp trích xuất một phần (đã trích {symbols_extracted} ký hiệu)."
    return {
        "error_line": error_line,
        "symbols_extracted": symbols_extracted,
        "warning": warning,
    }


def _has_table(conn: Any, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1",
        (name,),
    ).fetchone()
    return row is not None


def partial_extraction_for_file(
    store: GraphStore,
    rel_path: str | None,
    *,
    source: SourcePolicy | None = None,
) -> dict[str, Any] | None:
    """Trả thông tin `partial_extraction` nếu `rel_path` có lỗi `parse_partial` (và qua `source`)."""
    if not rel_path or rel_path == EXTERNAL_FILE:
        return None
    if source is not None and not source.allows(rel_path):
        return None
    if not _has_table(store.conn, "loi_phan_tich"):
        return None
    row = store.conn.execute(
        "SELECT l.chi_tiet FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND l.loai = 'parse_partial' LIMIT 1",
        (rel_path,),
    ).fetchone()
    if row is None:
        return None
    return _partial_payload(store, rel_path, row[0])


def partial_extraction_by_file(
    store: GraphStore,
    files: Iterable[str],
    *,
    source: SourcePolicy | None = None,
) -> dict[str, dict[str, Any]]:
    """Đọc hàng loạt `partial_extraction` cho danh sách tệp, tôn trọng `SourcePolicy`."""
    candidates = sorted({
        f for f in files
        if f and f != EXTERNAL_FILE and (source is None or source.allows(f))
    })
    if not candidates or not _has_table(store.conn, "loi_phan_tich"):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for start in range(0, len(candidates), 400):
        chunk = candidates[start:start + 400]
        marks = ",".join("?" * len(chunk))
        rows = store.conn.execute(
            "SELECT t.duong_dan_tuong_doi, l.chi_tiet,"
            " (SELECT count(*) FROM nut n WHERE n.ma_tep = t.ma_tep AND n.loai_nut <> 'file')"
            " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            f" WHERE l.loai = 'parse_partial' AND t.duong_dan_tuong_doi IN ({marks})",
            chunk,
        ).fetchall()
        for rel_path, chi_tiet, sym_count in rows:
            rel = str(rel_path)
            out[rel] = _partial_payload(store, rel, chi_tiet, {rel: int(sym_count)})
    return out


def _allow_checker(source: SourcePolicy | None):
    cache: dict[str, bool] = {}

    def allows_file(rel: str | None) -> bool:
        if source is None or rel is None or rel == EXTERNAL_FILE:
            return True
        ok = cache.get(rel)
        if ok is None:
            ok = source.allows(rel)
            cache[rel] = ok
        return ok

    def allows_node(kind: str, node_id: str, rel: str | None) -> bool:
        if source is None:
            return True
        if kind == NodeKind.DIRECTORY.value:
            return source.allows(node_id.removesuffix("#directory"), directory=True)
        return allows_file(rel)

    return allows_file, allows_node


def _filtered_store_stats(store: GraphStore, allows_file, allows_node) -> dict[str, Any]:
    """Tính `files`, `nodes_by_kind`, `edges_by_type`, `languages`, `unresolved*`, `hyperedges` sau lọc `SourcePolicy`."""
    q = store.conn.execute
    languages: Counter[str] = Counter()
    file_count = 0
    for rel, lang in q("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep"):
        if rel == EXTERNAL_FILE or not allows_file(str(rel)):
            continue
        file_count += 1
        languages[str(lang)] += 1

    nodes_by_kind: Counter[str] = Counter()
    for kind, nid, rel in q(
        "SELECT n.loai_nut, n.id_nut, t.duong_dan_tuong_doi FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ):
        if allows_node(str(kind), str(nid), str(rel) if rel is not None else None):
            nodes_by_kind[str(kind)] += 1

    edges_by_type: Counter[str] = Counter()
    for etype, sk, sid, srel, dk, did, drel in q(
        "SELECT c.loai_canh, ns.loai_nut, ns.id_nut, ts.duong_dan_tuong_doi,"
        " nd.loai_nut, nd.id_nut, td.duong_dan_tuong_doi"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
    ):
        if (
            allows_node(str(sk), str(sid), str(srel) if srel is not None else None)
            and allows_node(str(dk), str(did), str(drel) if drel is not None else None)
        ):
            edges_by_type[str(etype)] += 1

    unresolved = 0
    unresolved_failed = 0
    unresolved_calls = 0
    for ltype, status, nk, nid, nrel in q(
        "SELECT r.loai_tham_chieu, r.trang_thai, n.loai_nut, n.id_nut, t.duong_dan_tuong_doi"
        " FROM tham_chieu_chua_phan_giai r JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ):
        if not allows_node(str(nk), str(nid), str(nrel) if nrel is not None else None):
            continue
        unresolved += 1
        if status == "that_bai":
            unresolved_failed += 1
            if ltype == "CALLS":
                unresolved_calls += 1

    resolved_calls = edges_by_type.get("CALLS", 0)
    total_calls = resolved_calls + unresolved_calls
    call_resolution_rate = round(resolved_calls / total_calls, 4) if total_calls > 0 else None

    he_count = 0
    for he in store.list_hyperedges():
        if he.file and not allows_file(he.file):
            continue
        if all(allows_file(n.rpartition("::")[0].removesuffix("#file")) if "::" in n or n.endswith("#file") else True for n in he.nodes):
            he_count += 1

    return {
        "files": file_count,
        "nodes_by_kind": dict(nodes_by_kind),
        "edges_by_type": dict(edges_by_type),
        "languages": dict(languages),
        "unresolved": unresolved,
        "unresolved_ref_count": unresolved_failed,
        "call_resolution_rate": call_resolution_rate,
        "hyperedges": he_count,
    }


def _collect_parse_errors(store: GraphStore, allows_file) -> tuple[dict[str, Any], set[str], set[str]]:
    """Đọc `loi_phan_tich` đã lọc qua `SourcePolicy`; trả `(parse_errors_dict, failed_files, partial_files)`."""
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi, t.ngon_ngu, l.loai, l.chi_tiet"
        " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " ORDER BY t.duong_dan_tuong_doi, l.loai"
    ).fetchall()
    by_kind: Counter[str] = Counter()
    by_language: Counter[str] = Counter()
    grouped: dict[tuple[str, str, str], list[str]] = defaultdict(list)
    items: list[dict[str, Any]] = []
    failed_files: set[str] = set()
    partial_files: set[str] = set()

    for rel_path, lang, kind, chi_tiet in rows:
        rel = str(rel_path)
        if rel == EXTERNAL_FILE or not allows_file(rel):
            continue
        k = str(kind)
        lg = str(lang)
        if k in _FAILED_ERROR_KINDS:
            failed_files.add(rel)
        elif k == "parse_partial":
            partial_files.add(rel)
        by_kind[k] += 1
        by_language[lg] += 1
        default_phase, remediation = _ERROR_PHASE_AND_REMEDIATION.get(
            k, ("extract", "Kiểm tra tệp nguồn và chạy lại lập chỉ mục.")
        )
        error_line, _syms, parsed_phase, message = _parse_chi_tiet(chi_tiet)
        phase = parsed_phase or default_phase
        grouped[(lg, phase, k)].append(rel)
        if len(items) < _MAX_ERROR_ITEMS:
            location = f"{rel}:{error_line}" if error_line is not None else rel
            msg_text = str(message or chi_tiet or "")
            items.append({
                "file": rel,
                "kind": k,
                "language": lg,
                "phase": phase,
                "line": error_line,
                "error_line": error_line,
                "location": location,
                "message": msg_text,
                "detail": message or chi_tiet,
                "remediation": remediation,
            })

    partial_files -= failed_files
    groups = [
        {
            "language": lg,
            "phase": phase,
            "kind": k,
            "count": len(paths),
            "remediation": _ERROR_PHASE_AND_REMEDIATION.get(
                k, ("extract", "Kiểm tra tệp nguồn và chạy lại lập chỉ mục.")
            )[1],
            "files": paths[:_MAX_ERROR_ITEMS],
        }
        for (lg, phase, k), paths in sorted(grouped.items())
    ]
    return (
        {
            "total": sum(by_kind.values()),
            "by_kind": dict(by_kind),
            "by_language": dict(by_language),
            "groups": groups,
            "files": items,
        },
        failed_files,
        partial_files,
    )


def _record_unreadable_errors(parse_errors: dict[str, Any] | None, unreadable_paths: list[str]) -> None:
    if parse_errors is None or not unreadable_paths:
        return
    msg = "Không đọc được thư mục/đường dẫn khi quét"
    remediation = _ERROR_PHASE_AND_REMEDIATION["read"][1]
    parse_errors["total"] = int(parse_errors.get("total", 0)) + len(unreadable_paths)
    by_kind = dict(parse_errors.get("by_kind", {}))
    by_kind["read"] = by_kind.get("read", 0) + len(unreadable_paths)
    parse_errors["by_kind"] = by_kind
    by_lang = dict(parse_errors.get("by_language", {}))
    by_lang["unknown"] = by_lang.get("unknown", 0) + len(unreadable_paths)
    parse_errors["by_language"] = by_lang
    groups = list(parse_errors.get("groups", []))
    groups.append({
        "language": "unknown",
        "phase": "discovery",
        "kind": "read",
        "count": len(unreadable_paths),
        "remediation": remediation,
        "files": unreadable_paths[:_MAX_ERROR_ITEMS],
    })
    parse_errors["groups"] = groups
    files = list(parse_errors.get("files", []))
    for u in unreadable_paths:
        if len(files) >= _MAX_ERROR_ITEMS:
            break
        files.append({
            "file": u,
            "kind": "read",
            "language": "unknown",
            "phase": "discovery",
            "line": None,
            "error_line": None,
            "location": u,
            "message": msg,
            "detail": msg,
            "remediation": remediation,
        })
    parse_errors["files"] = files


def _compute_coverage_and_unmapped(
    store: GraphStore,
    root: Path,
    sources_dir: Path | None,
    *,
    source: SourcePolicy | None,
    allows_file,
    failed_files: set[str],
    partial_files: set[str],
    unresolved_refs: int,
    parse_errors: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    tep_paths = {
        p for p in store.file_records()
        if p != EXTERNAL_FILE and allows_file(p)
    }
    included_count = len(tep_paths - failed_files)
    partial_count = len(partial_files & tep_paths)
    failed_count = len(failed_files & tep_paths)

    no_symbol_tep = {
        str(r[0]) for r in store.conn.execute(
            "SELECT t.duong_dan_tuong_doi FROM tep t"
            " WHERE t.duong_dan_tuong_doi <> ?"
            " AND NOT EXISTS (SELECT 1 FROM nut n WHERE n.ma_tep = t.ma_tep AND n.loai_nut <> 'file')",
            (EXTERNAL_FILE,),
        )
        if allows_file(str(r[0]))
    }

    root_path = Path(root)
    unindexed_paths: set[str] = set()
    skipped = 0
    excluded = 0
    candidates: int | None = None
    unreadable_visible: list[str] = []
    warnings: list[str] = []
    if root_path.is_dir():
        docs, media = store.last_doc_flags()
        excludes = store.last_exclude()
        skip_stats: dict[str, int] = {}
        unreadable: list[str] = []
        try:
            discovered = list(discover(
                root_path,
                subdir=store.last_scope(),
                exclude=excludes,
                include_docs=docs,
                include_media=media,
                include_config=store.last_config_flag(),
                include_images=store.last_image_flag(),
                sources_dir=sources_dir,
                unreadable=unreadable,
                skip_stats=skip_stats,
            ))
            disk_paths = {f.rel_path for f in discovered if allows_file(f.rel_path)}
            unindexed_paths = disk_paths - tep_paths
            skipped = skip_stats.get("bundle", 0) + skip_stats.get("dense", 0)
            if source is None:
                user_excluded = 0
                if excludes:
                    all_unexcluded = {
                        f.rel_path for f in discover(
                            root_path,
                            subdir=store.last_scope(),
                            exclude=None,
                            include_docs=docs,
                            include_media=media,
                            include_config=store.last_config_flag(),
                            include_images=store.last_image_flag(),
                            sources_dir=sources_dir,
                        )
                    }
                    user_excluded = len(all_unexcluded - {f.rel_path for f in discovered})
                excluded = skip_stats.get("sensitive", 0) + user_excluded
            unreadable_visible = [
                u for u in dict.fromkeys(unreadable)
                if source is None or u in ("", ".") or (source.allows(u, directory=True) and source.allows(u))
            ]
            if unreadable_visible:
                candidates = None
                preview = ", ".join(unreadable_visible[:5])
                suffix = f" (+{len(unreadable_visible) - 5})" if len(unreadable_visible) > 5 else ""
                warnings.append(
                    f"Không đọc được {len(unreadable_visible)} thư mục/đường dẫn khi quét ({preview}{suffix});"
                    " không thể xác định đầy đủ tỷ lệ bao phủ."
                )
                _record_unreadable_errors(parse_errors, unreadable_visible)
            else:
                candidates = included_count + failed_count + len(unindexed_paths) + excluded + skipped
        except OSError:
            candidates = None

    coverage_pct = round((included_count / candidates) * 100, 2) if candidates is not None and candidates > 0 else None
    coverage = {
        "candidates": candidates,
        "included": included_count,
        "partial": partial_count,
        "excluded": excluded,
        "unindexed": len(unindexed_paths),
        "skipped": skipped,
        "failed": failed_count,
        "coverage_pct": coverage_pct,
        "unresolved_refs": unresolved_refs,
        "unreadable_paths": unreadable_visible[:_MAX_ERROR_ITEMS],
        "warnings": warnings,
    }
    unmapped = sorted(no_symbol_tep | unindexed_paths)[:_MAX_UNMAPPED_FILES]
    return coverage, unmapped


def stats_json(store: GraphStore, root: Path, sources_dir: Path | None = None,
               *, out_dir: Path | None = None, source: SourcePolicy | None = None) -> dict:
    allows_file, allows_node = _allow_checker(source)
    if source is not None:
        stats = _filtered_store_stats(store, allows_file, allows_node)
    else:
        stats = store.stats()
        ext = store.file_record(EXTERNAL_FILE)
        if ext is not None:
            langs = dict(stats["languages"])
            remaining = langs.get(ext.language, 0) - 1
            if remaining > 0:
                langs[ext.language] = remaining
            else:
                langs.pop(ext.language, None)
            stats = {**stats, "files": max(0, stats["files"] - 1), "languages": langs}
    generic = sorted(lang for lang in stats["languages"] if lang not in FULL_SUPPORT and lang not in DOC_LANGUAGES
                     and lang != "external" and not is_source_language(lang))
    parse_errors, failed_files, partial_files = _collect_parse_errors(store, allows_file)
    coverage, unmapped_files = _compute_coverage_and_unmapped(
        store,
        root,
        sources_dir,
        source=source,
        allows_file=allows_file,
        failed_files=failed_files,
        partial_files=partial_files,
        unresolved_refs=int(stats.get("unresolved", 0)),
        parse_errors=parse_errors,
    )
    return {
        **stats,
        "hyperedge_count": int(stats.get("hyperedges", 0)),
        "generic_languages": generic,
        "coverage": coverage,
        "parse_errors": parse_errors,
        "unmapped_files": unmapped_files,
        **freshness(store, root, sources_dir, out_dir=out_dir, source=source),
    }


def get_node_json(store: GraphStore, node_id: str, *, source: SourcePolicy | None = None) -> dict:
    node = store.get_node(node_id)
    if node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")
    hyperedges = [hyperedge_json(he) for he in store.list_hyperedges(node_ids=[node.id])]
    if source is not None:
        for he in hyperedges:
            if isinstance(he.get("label"), str):
                he["label"] = escape_display_identifier(he["label"])
    out = {
        **_node_dicts(store, [node], source)[0],
        "hyperedge_count": len(hyperedges),
        "hyperedges": hyperedges,
    }
    partial = partial_extraction_for_file(store, node.file, source=source)
    if partial is not None:
        out["partial_extraction"] = partial
    return out


def parse_edge_types(names) -> set[EdgeType]:
    try:
        return {EdgeType(t) for t in names if t}
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Loại cạnh không hợp lệ: {exc}") from exc


def neighbors_json(store: GraphStore, node: str, types: set[EdgeType] | None, direction: str, depth: int,
                   limit: int, *, source: SourcePolicy | None = None) -> dict:
    try:
        hood = store.neighbors(node, types=types, direction=direction, depth=depth, limit=limit)  # type: ignore[arg-type]
    except KeyError as exc:
        raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
    return {"nodes": _node_dicts(store, hood.nodes, source), "edges": [edge_json(e) for e in hood.edges],
            "truncated": hood.truncated, "total": hood.total}


def _validate_code_bytes(data: bytes, display: str) -> bytes:
    if len(data) > MAX_CODE_FILE_BYTES:
        limit_mb = MAX_CODE_FILE_BYTES // (1024 * 1024)
        raise ApiError(413, "file_too_large", f"Tệp quá lớn để đọc dạng mã (vượt {limit_mb} MB): {display}")
    if b"\x00" in data:
        raise ApiError(415, "binary_file", f"Tệp nhị phân, không đọc dạng chữ được: {display}")
    return data


def _read_bounded_text_bytes(target: Path, display: str) -> bytes:
    try:
        st = target.stat()
    except OSError as exc:
        raise ApiError(404, "file_not_found", f"Tệp không còn tồn tại: {display}") from exc
    if st.st_size > MAX_CODE_FILE_BYTES:
        limit_mb = MAX_CODE_FILE_BYTES // (1024 * 1024)
        raise ApiError(413, "file_too_large", f"Tệp quá lớn để đọc dạng mã (vượt {limit_mb} MB): {display}")
    try:
        with target.open("rb") as fh:
            data = fh.read(MAX_CODE_FILE_BYTES + 1)
    except OSError as exc:
        raise ApiError(404, "file_not_found", f"Không đọc được tệp: {display}") from exc
    return _validate_code_bytes(data, display)


def _read_cached_transcript(transcript_dir: Path | None, sha256: str, file: str) -> list[str]:
    if not is_valid_sha256(sha256):
        raise ApiError(400, "bad_graph_data", f"Mã băm tệp không hợp lệ trong CSDL: {file}")
    cached: Path | None = None
    if transcript_dir is not None:
        base = transcript_dir.resolve()
        candidate = base / f"{sha256}.txt"
        if candidate.is_symlink() or (candidate.exists() and not candidate.resolve().is_relative_to(base)):
            raise ApiError(400, "bad_path", "Đường dẫn bản chép lời không an toàn")
        cached = candidate
    if cached is None or not cached.is_file():
        raise ApiError(404, "no_text", f"Chưa có nội dung chữ cho {file}")
    return _read_bounded_text_bytes(cached, file).decode("utf-8", errors="replace").splitlines()


def _load_code_lines(record, path: Path, file: str, *, transcript_dir: Path | None,
                     snapshot: bytes | None) -> tuple[list[str], bytes | None]:
    if record.language in ("media", "google_workspace"):
        # audio/video, lối tắt Google: phục vụ chữ đã lưu lúc index, không đọc lại tệp hay gọi gws
        return _read_cached_transcript(transcript_dir, record.sha256, file), None
    if record.language in CONVERTED_LANGUAGES:  # docx/xlsx/PDF: chuyển lại sang chữ, cùng hàm lúc index
        if snapshot is None:
            return doc_text(path, record.language).splitlines(), None
        # Bộ chuyển đổi mở tên tệp. Chỉ đưa cho nó các byte đã xác nhận từ handle.
        with TemporaryDirectory(prefix="nexgraph-ai-doc-") as tmp:
            document = Path(tmp) / f"document.{record.language}"
            document.write_bytes(snapshot)
            return doc_text(document, record.language).splitlines(), None
    raw_bytes = _validate_code_bytes(snapshot, file) if snapshot is not None else _read_bounded_text_bytes(path, file)
    return raw_bytes.decode("utf-8", errors="replace").splitlines(), raw_bytes


def normalize_rel_file_path(file: str) -> str:
    """Chuẩn hoá dấu `\\` của Windows thành `/` cho đường dẫn tương đối trong dự án; từ chối ổ đĩa/UNC."""
    if not isinstance(file, str):
        raise ApiError(400, "bad_path", "Đường dẫn phải là đường dẫn tương đối nằm trong dự án")
    raw = file.strip()
    if raw.startswith(("\\\\", "//")) or (len(raw) >= 2 and raw[1] == ":" and raw[0].isalpha()):
        raise ApiError(400, "bad_path", "Đường dẫn phải là đường dẫn tương đối nằm trong dự án")
    norm = raw.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def read_code(store: GraphStore, root: Path, file: str, start: int | None, end: int | None, *,
              transcript_dir: Path | None = None, source: SourcePolicy | None = None,
              sources_dir: Path | None = None, redact_documents: bool = False) -> dict:
    if is_source_path(file):
        raise ApiError(404, "file_not_found", "Nút đến từ nguồn bổ sung, không có mã nguồn")
    source_name = file
    external = source_path(root, file, sources_dir)
    if external is not None:  # nguồn tải từ URL: ngoài dự án nên không qua .gitignore, nhưng vẫn theo mẫu loại trừ AI
        if source is not None and not source.allows(file):
            raise protected_source()
        path = external
        if source is not None:
            source = SourcePolicy(external.parent)
            source_name = external.name
            path = source.root / source_name
    else:
        path = source.resolve(file) if source else safe_project_path(root, file)
    record = store.file_record(file)
    if record is None:  # chỉ phục vụ tệp đã được lập chỉ mục (không đọc .git, .nexgraph, khóa bí mật...)
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {file}")
    if not path.is_file():
        raise ApiError(404, "file_not_found", f"Tệp không còn tồn tại: {file}")
    first = 1 if start is None else start
    if first < 1 or (end is not None and (end < first or end - first + 1 > MAX_CODE_LINES)):
        raise ApiError(400, "bad_param", f"start >= 1, end >= start, tối đa {MAX_CODE_LINES} dòng mỗi lần")
    cached_text = record.language in ("media", "google_workspace")
    snapshot = source.read(source_name, path) if source and not cached_text else None
    lines, raw_bytes = _load_code_lines(record, path, file, transcript_dir=transcript_dir, snapshot=snapshot)
    # Đường tới model: tài liệu trả bản đã che (re-review #52 Important 2). Tệp mã giữ nguyên.
    is_document = redact_documents and record.language in DOC_LANGUAGES | CONFIG_LANGUAGES and record.language != "image"
    pre_redacted = False
    if is_document and any("PRIVATE KEY" in line for line in lines):
        # Khối PEM: che cả tệp (giữ số dòng) để dải bắt đầu giữa khối vẫn không lộ thân base64.
        lines = redact_doc_secrets("\n".join(lines)).splitlines()
        pre_redacted = True
    last = min(len(lines), end if end is not None else first + MAX_CODE_LINES - 1)
    if raw_bytes is not None:
        digest = hashlib.sha256(raw_bytes).hexdigest()
    elif snapshot is not None:
        digest = hashlib.sha256(snapshot).hexdigest()
    else:
        digest = sha256_file(path)
    # REV-21: chỉ cắt ngầm khi người đọc không truyền `end` mà tệp dài hơn giới hạn; xin dải cụ thể thì
    # trả đúng dải đó, không tính là cắt (MCP/UI đọc cả tệp mới là chỗ trước đây mất dòng mà không báo).
    truncated = end is None and last < len(lines)
    text = "\n".join(lines[first - 1:last])
    if is_document and not pre_redacted:
        text = redact_doc_secrets(text)
    out: dict[str, Any] = {
        "file": file, "start": first, "end": last, "text": text,
        "language": language_of(file) or record.language, "stale": digest != record.sha256,
        "truncated": truncated,
    }
    partial = partial_extraction_for_file(store, file, source=None if external is not None else source)
    if partial is not None:
        out["partial_extraction"] = partial
    return out


def _node_degrees(store: GraphStore, node_ids: Iterable[str]) -> dict[str, int]:
    ids = list(dict.fromkeys(nid for nid in node_ids if nid))
    if not ids:
        return {}
    pks: dict[str, int] = {}
    for start in range(0, len(ids), 400):
        chunk = ids[start:start + 400]
        marks = ",".join("?" * len(chunk))
        for nid, pk in store.conn.execute(f"SELECT id_nut, ma_nut FROM nut WHERE id_nut IN ({marks})", chunk):
            pks[str(nid)] = int(pk)
    if not pks:
        return {}
    pk_to_nid = {pk: nid for nid, pk in pks.items()}
    deg: dict[str, int] = {nid: 0 for nid in pks}
    pk_list = list(pk_to_nid)
    for start in range(0, len(pk_list), 400):
        pk_chunk = pk_list[start:start + 400]
        marks = ",".join("?" * len(pk_chunk))
        for pk, cnt in store.conn.execute(
            f"SELECT ma_nut_nguon, count(*) FROM canh WHERE ma_nut_nguon IN ({marks}) GROUP BY ma_nut_nguon",
            pk_chunk,
        ):
            nid = pk_to_nid.get(int(pk))
            if nid:
                deg[nid] = deg.get(nid, 0) + int(cnt)
        for pk, cnt in store.conn.execute(
            f"SELECT ma_nut_dich, count(*) FROM canh WHERE ma_nut_dich IN ({marks}) GROUP BY ma_nut_dich",
            pk_chunk,
        ):
            nid = pk_to_nid.get(int(pk))
            if nid:
                deg[nid] = deg.get(nid, 0) + int(cnt)
    return deg


def search_json(store: GraphStore, q: str, kinds, limit: int, *, source: SourcePolicy | None = None,
                mode: str = "keyword", data_dir: Path | None = None,
                project_id: str | None = None, any_terms: bool = False,
                explain: bool = False, root: Path | None = None) -> list[dict]:
    if not q.strip():
        raise ApiError(400, "bad_param", "Cần ít nhất một từ để tìm kiếm")
    if mode not in ("keyword", "semantic", "hybrid"):
        raise ApiError(400, "bad_param", f"Chế độ tìm kiếm không hợp lệ: {mode}")
    try:
        wanted = {NodeKind(k) for k in kinds if k} if kinds else None
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Loại nút không hợp lệ: {exc}") from exc

    explained_rows: list[dict[str, Any]] = []
    if mode == "keyword":
        if build_match_query(q) is None:
            # Câu toàn hư từ (vd "làm sao") trả cùng gợi ý thân thiện với ask/context (M5, review 23/11).
            if has_words(q):
                raise ApiError(400, "bad_param", NO_MATCH_SUGGESTION)
            # Truy vấn chỉ gồm ký tự đặc biệt FTS5 (`"`, `*`, `()`…): trả rỗng 200 OK thay vì HTTP 400.
            return []
        raw_hits = search(store.conn, q, kinds=wanted, limit=min(max(limit * 3, 25), 100), any_terms=any_terms)
        if source is not None:
            raw_hits = [(n, s) for n, s in raw_hits if n.file is None or source.allows(n.file)]
        degrees = _node_degrees(store, [n.id for n, _ in raw_hits])
        for rank, (node, raw_score) in enumerate(raw_hits, start=1):
            boost, boost_reasons = compound_match_boost(q, node.label, node.qualified_name)
            deg = degrees.get(node.id, 0)
            final_score, hub_pen = hub_bias_penalty(float(raw_score) + boost, deg)
            reasons = ["search", *boost_reasons]
            if hub_pen > 0.0:
                reasons.append("hub_penalty")
            explained_rows.append({
                "node": node,
                "score": final_score,
                "explain": {
                    "mode": "keyword",
                    "ranks": {"search": rank},
                    "contributions": {"search": round(float(raw_score), 6)},
                    "weights": {"search": 1.0},
                    "reasons": reasons,
                    "compound_boost": boost,
                    "compound_reasons": boost_reasons,
                    "hub_degree": deg,
                    "hub_penalty": hub_pen,
                    "tie_breaker": {"rule": "id_asc", "id": node.id},
                    "vector_enabled": False,
                },
            })
        explained_rows.sort(key=lambda item: (-item["score"], item["node"].id))
        explained_rows = explained_rows[:limit]
    else:
        from nexgraph_engine.analysis.semantic_search.search import (
            SemanticSearchUnavailable,
            merge_hybrid_explain,
            semantic_hits_weighted,
        )
        if data_dir is None:
            raise ApiError(400, "bad_param", "Tìm kiếm ngữ nghĩa cần thư mục dữ liệu engine")
        try:
            vector_hits, weight = semantic_hits_weighted(
                store, Path(root) if root is not None else Path("."), q, data_dir=Path(data_dir),
                project_id=project_id, source=source, limit=max(limit, 20), kinds=wanted)
        except SemanticSearchUnavailable as exc:
            raise ApiError(400, "semantic_disabled", str(exc)) from exc
        if mode == "semantic":
            degrees = _node_degrees(store, [n.id for n, _ in vector_hits])
            for rank, (node, raw_score) in enumerate(vector_hits, start=1):
                boost_raw, boost_reasons = compound_match_boost(q, node.label, node.qualified_name)
                boost = round(boost_raw / 61.0, 6) if boost_raw > 0.0 else 0.0
                deg = degrees.get(node.id, 0)
                final_score, hub_pen = hub_bias_penalty(float(raw_score) + boost, deg)
                reasons = ["vector", *boost_reasons]
                if hub_pen > 0.0:
                    reasons.append("hub_penalty")
                explained_rows.append({
                    "node": node,
                    "score": final_score,
                    "explain": {
                        "mode": "semantic",
                        "ranks": {"vector": rank},
                        "contributions": {"vector": round(float(raw_score), 6)},
                        "weights": {"vector": float(weight)},
                        "reasons": reasons,
                        "compound_boost": boost,
                        "compound_reasons": boost_reasons,
                        "hub_degree": deg,
                        "hub_penalty": hub_pen,
                        "tie_breaker": {"rule": "id_asc", "id": node.id},
                        "vector_enabled": True,
                    },
                })
            explained_rows.sort(key=lambda item: (-item["score"], item["node"].id))
            explained_rows = explained_rows[:limit]
        else:
            keyword_hits = ([] if build_match_query(q) is None
                            else search(store.conn, q, kinds=wanted, limit=max(limit * 3, 25), any_terms=True))
            if source is not None:
                keyword_hits = [(n, s) for n, s in keyword_hits if n.file is None or source.allows(n.file)]
            degrees = _node_degrees(store, [n.id for n, _ in keyword_hits] + [n.id for n, _ in vector_hits])
            for row in merge_hybrid_explain(
                keyword_hits, vector_hits, weight, limit, degrees=degrees, query=q,
            ):
                explained_rows.append({
                    "node": row["node"],
                    "score": row["score"],
                    "explain": {
                        "mode": "hybrid",
                        "k": row["k"],
                        "ranks": row["ranks"],
                        "contributions": row["contributions"],
                        "weights": row["weights"],
                        "rrf_score": row["rrf_score"],
                        "source_scores": row["source_scores"],
                        "reasons": row["reasons"],
                        "compound_boost": row["compound_boost"],
                        "compound_reasons": row["compound_reasons"],
                        "hub_degree": row["hub_degree"],
                        "hub_penalty": row["hub_penalty"],
                        "tie_breaker": row["tie_breaker"],
                        "vector_enabled": row["vector_enabled"],
                    },
                })

    nodes = [row["node"] for row in explained_rows]
    nodes_by_id = {d["id"]: d for d in _node_dicts(store, nodes, source)}
    partials = partial_extraction_by_file(store, [n.file for n in nodes if n.file], source=source)
    results: list[dict] = []
    for row in explained_rows:
        n = row["node"]
        item: dict = {"node": nodes_by_id[n.id], "score": row["score"]}
        if explain:
            item["explain"] = row["explain"]
        if n.file and n.file in partials:
            item["partial_extraction"] = partials[n.file]
        results.append(item)
    return results


def architecture_json(conn, parent: str | None) -> dict:
    try:
        view = build_view(conn, parent or None)
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    return {
        "parent": {"id": view.parent[0], "label": view.parent[1]} if view.parent else None,
        "blocks": [{"id": b.id, "label": b.label, "kind": b.kind, "size": b.size, "symbols": b.symbols,
                    "drillable": b.drillable} for b in view.blocks],
        "links": [{"from": l.source, "to": l.target, "count": l.count, "types": l.types} for l in view.links],
    }


def evidence_json(conn, from_: str, to: str, limit: int) -> list[dict]:
    try:
        items = evidence_items(conn, from_, to, limit=limit)
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {exc.args[0]}") from exc
    return [{
        "edge": edge_json(it.edge),
        "file": it.edge.file,
        "line": it.edge.edge.line,
        "source_label": it.source_label,
        "target_label": it.target_label,
        "target_file": it.target_file,
    } for it in items]


def changes_json(store, root, *, include_http: bool = True, source: SourcePolicy | None = None) -> dict:
    cs = read_changes(root, store)
    report = analyze(store.conn, cs, include_http=include_http)
    changed = _node_dicts(store, list(report.changed_nodes), source)
    impacted = _node_dicts(store, [i.node for i in report.impacted], source)
    return {
        "base": cs.base, "base_commit": cs.base_commit, "note": cs.note,
        "changed_files": [{"path": f.path, "status": f.status, "old_path": f.old_path} for f in cs.files],
        "changed_nodes": changed,
        "impacted": [{"node": node, "score": i.score, "hops": i.hops}
                     for node, i in zip(impacted, report.impacted, strict=True)],
        "tests": _node_dicts(store, list(report.tests), source),
        "test_gaps": _node_dicts(store, list(report.test_gaps), source),
        "truncated": cs.truncated or report.truncated,
    }


_CONFIG_FILE_EXTS = frozenset({
    ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".env", ".tf", ".tfvars",
})
_SENSITIVE_CONFIG_SUFFIXES = (
    "PASSWORD", "PASSWD", "PWD", "PASSPHRASE", "SECRET", "TOKEN",
    "CREDENTIALS", "CREDENTIAL", "APIKEY", "PRIVATEKEY", "ACCESSKEY", "AUTHKEY", "KEY",
)
_NON_SECRET_CONFIG_KEYS = frozenset({
    "PRIMARYKEY", "FOREIGNKEY", "SORTKEY", "CACHEKEY", "HASHKEY", "INDEXKEY", "ROWKEY", "MAPKEY",
    "PUBLICKEY", "HOTKEY", "NODEKEY", "FIELDKEY", "OBJECTKEY", "JOINKEY", "ROUTINGKEY",
})
_CONFIG_ASSIGN_RE = re.compile(r'^\s*(?:export\s+)?["\']?([A-Za-z0-9_.-]+)["\']?\s*(?::=|:|=)')


def _is_config_file(rel_path: str) -> bool:
    lang = language_of(rel_path)
    if lang in CONFIG_LANGUAGES or lang == "terraform":
        return True
    suffix = Path(rel_path).suffix.lower()
    return suffix in _CONFIG_FILE_EXTS


def _is_sensitive_config_key(key: str) -> bool:
    compact = re.sub(r"[^A-Z0-9]", "", key.upper())
    if not compact or compact in _NON_SECRET_CONFIG_KEYS:
        return False
    return any(compact.endswith(suf) for suf in _SENSITIVE_CONFIG_SUFFIXES)


def _extract_config_key(raw_line: str) -> str | None:
    m = _CONFIG_ASSIGN_RE.match(raw_line or "")
    return m.group(1) if m else None


def _file_comment_string_spans(
    source: SourcePolicy,
    rel_file: str,
    cache: dict[str, tuple[list[str], list[tuple[tuple[int, int], tuple[int, int], str]]]],
) -> tuple[list[str], list[tuple[tuple[int, int], tuple[int, int], str]]]:
    cached = cache.get(rel_file)
    if cached is not None:
        return cached
    try:
        text = read_source_text(source, rel_file, source.resolve(rel_file))
    except ApiError:
        text = None
    if text is None:
        res: tuple[list[str], list[tuple[tuple[int, int], tuple[int, int], str]]] = ([], [])
        cache[rel_file] = res
        return res
    lines = text.splitlines()
    spans: list[tuple[tuple[int, int], tuple[int, int], str]] = []
    ast_lang = lang_for_path(rel_file)
    if ast_lang and _AST_SG_ROOT is not None:
        try:
            root_node = _AST_SG_ROOT(text, ast_lang).root()
            stack = [root_node]
            while stack:
                cur = stack.pop()
                kind = str(cur.kind()).lower()
                if "comment" in kind:
                    rng = cur.range()
                    spans.append(((rng.start.line + 1, rng.start.column), (rng.end.line + 1, rng.end.column), "comment"))
                    continue
                if "string" in kind or kind == "template_literal":
                    rng = cur.range()
                    spans.append(((rng.start.line + 1, rng.start.column), (rng.end.line + 1, rng.end.column), "string"))
                    continue
                stack.extend(cur.children())
        except Exception:
            spans = []
    res = (lines, spans)
    cache[rel_file] = res
    return res


def _classify_line_occurrence(
    raw_line: str,
    line_no: int,
    token: str,
    spans: list[tuple[tuple[int, int], tuple[int, int], str]],
) -> str:
    """Phân loại một lần xuất hiện của `token` trên `raw_line` thành `comment`, `string`, hoặc `code`."""
    pat = re.compile(rf"(?<![A-Za-z0-9_]){re.escape(token)}(?![A-Za-z0-9_])")
    matches = list(pat.finditer(raw_line))
    if not matches:
        return "code"

    if spans:
        kinds: list[str] = []
        for m in matches:
            pos = (line_no, m.start())
            hit_kind = "code"
            for start_pos, end_pos, sp_kind in spans:
                if start_pos <= pos < end_pos:
                    hit_kind = sp_kind
                    break
            kinds.append(hit_kind)
        if any(k == "code" for k in kinds):
            return "code"
        return kinds[0]

    stripped = raw_line.lstrip()
    if stripped.startswith(("#", "//", "/*", "*", "--", "<!--")):
        return "comment"
    # Kiểm tra đơn giản khi không có AST: nếu mọi vị trí đều nằm trong '...' hoặc "..." thì là chuỗi.
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(raw_line):
        if escaped:
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif (ch == "#" or raw_line[idx:idx + 2] == "//") and not in_single and not in_double:
            if all(m.start() > idx for m in matches):
                return "comment"
            break
    # Đánh dấu ở giữa chuỗi nếu có dấu nháy bọc quanh toàn bộ khớp đầu tiên.
    first_col = matches[0].start()
    prefix = raw_line[:first_col]
    if (prefix.count('"') % 2 == 1) or (prefix.count("'") % 2 == 1) or (prefix.count("`") % 2 == 1):
        return "string"
    return "code"


def _discover_aliases(
    root: Path,
    source: SourcePolicy,
    target_name: str,
    limit: int,
) -> dict[str, dict[str, Any]]:
    """Tìm bí danh (`import X as Y`, `import { X as Y }`, `Y = X`) cho `target_name`."""
    aliases: dict[str, dict[str, Any]] = {}
    if not target_name:
        return aliases
    pat = rf"(?<![A-Za-z0-9_]){re.escape(target_name)}(?![A-Za-z0-9_])"
    try:
        res = project_grep(root, source, pat, literal=False, case_sensitive=True, limit=max(50, limit), enclosing=True)
    except ApiError as exc:
        if exc.code == "protected_source":
            return aliases
        raise
    as_re = re.compile(rf"(?<![A-Za-z0-9_]){re.escape(target_name)}\s+as\s+([A-Za-z_][A-Za-z0-9_]*)")
    assign_re = re.compile(rf"^\s*(?:const|let|var|final)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z0-9_.]*\.)?{re.escape(target_name)}\s*;?\s*$")
    for item in res.get("matches") or []:
        rel = str(item.get("file") or "")
        if _is_config_file(rel):
            continue
        txt = str(item.get("text") or "")
        for m in as_re.finditer(txt):
            al = m.group(1)
            if al != target_name and al not in aliases:
                aliases[al] = {
                    "alias": al,
                    "target": target_name,
                    "file": rel,
                    "line": item.get("line"),
                    "enclosing": item.get("enclosing"),
                    "kind": "import_alias",
                }
        m_assign = assign_re.match(txt)
        if m_assign:
            al = m_assign.group(1)
            if al != target_name and al not in aliases:
                aliases[al] = {
                    "alias": al,
                    "target": target_name,
                    "file": rel,
                    "line": item.get("line"),
                    "enclosing": item.get("enclosing"),
                    "kind": "binding_alias",
                }
    return aliases


def _load_unresolved_cross_refs(
    store: GraphStore,
    source: SourcePolicy,
    model: ModelGraph,
    search_names: list[str],
    text_limit: int,
) -> dict[tuple[str, int], dict[str, Any]]:
    unresolved_by_loc: dict[tuple[str, int], dict[str, Any]] = {}
    if not search_names or not _has_table(store.conn, "tham_chieu_chua_phan_giai"):
        return unresolved_by_loc
    conds = []
    args: list[Any] = []
    for sname in search_names:
        conds.append("r.ten_tham_chieu = ? OR r.ten_tham_chieu LIKE ?")
        args.extend([sname, f"%.{sname}"])
    rows = store.conn.execute(
        "SELECT r.ten_tham_chieu, r.loai_tham_chieu, r.dong, r.cot, r.trang_thai,"
        " n.id_nut, n.nhan, t.duong_dan_tuong_doi AS file"
        " FROM tham_chieu_chua_phan_giai r JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE ({' OR '.join(conds)}) ORDER BY t.duong_dan_tuong_doi, r.dong LIMIT ?",
        [*args, max(50, text_limit)],
    ).fetchall()
    for row in rows:
        rel_f = row["file"]
        if rel_f and not source.allows(str(rel_f)):
            continue
        cid = str(row["id_nut"])
        if not model.allows_node(cid):
            continue
        loc = (str(rel_f or ""), int(row["dong"]))
        unresolved_by_loc[loc] = {
            "file": rel_f,
            "line": int(row["dong"]),
            "column": int(row["cot"]),
            "ref_name": str(row["ten_tham_chieu"]),
            "ref_type": str(row["loai_tham_chieu"]),
            "status": str(row["trang_thai"]),
            "caller_id": cid,
            "caller_label": str(row["nhan"]),
            "category": "unresolved",
        }
    return unresolved_by_loc


def _classify_cross_check_grep(
    root: Path,
    source: SourcePolicy,
    target: Node,
    bare_label: str,
    aliases_map: dict[str, dict[str, Any]],
    confirmed_locs: set[tuple[str, int]],
    unresolved_by_loc: dict[tuple[str, int], dict[str, Any]],
    text_limit: int,
) -> dict[str, list[dict[str, Any]]]:
    buckets: dict[str, list[dict[str, Any]]] = {
        "text_only": [],
        "aliases": list(aliases_map.values()),
        "unresolved": [],
        "comments": [],
        "strings": [],
        "config": [],
    }
    seen_locs: set[tuple[str, int, str]] = set()
    file_cache: dict[str, tuple[list[str], list[tuple[tuple[int, int], tuple[int, int], str]]]] = {}

    def _scan_token(token: str, *, alias_of: str | None = None) -> None:
        if not token:
            return
        pat = rf"(?<![A-Za-z0-9_]){re.escape(token)}(?![A-Za-z0-9_])"
        try:
            grep_res = project_grep(
                root, source, pat, literal=False, case_sensitive=True, limit=text_limit, enclosing=True,
            )
        except ApiError as exc:
            if exc.code == "protected_source":
                return
            raise
        for hit in grep_res.get("matches") or []:
            rel_f = str(hit.get("file") or "")
            line_no = int(hit.get("line") or 0)
            if not rel_f or line_no < 1 or (rel_f, line_no, token) in seen_locs:
                continue
            seen_locs.add((rel_f, line_no, token))
            lines, spans = _file_comment_string_spans(source, rel_f, file_cache)
            raw_line = lines[line_no - 1] if 1 <= line_no <= len(lines) else str(hit.get("text") or "")

            if _is_config_file(rel_f):
                key_name = _extract_config_key(raw_line)
                if key_name and not _is_sensitive_config_key(key_name):
                    buckets["config"].append({
                        "file": rel_f, "line": line_no, "key": key_name,
                        "category": "config", "value_redacted": True,
                    })
                elif key_name is None and _classify_line_occurrence(raw_line, line_no, token, spans) == "comment":
                    buckets["comments"].append({
                        "file": rel_f, "line": line_no, "text": str(hit.get("text") or ""),
                        "enclosing": hit.get("enclosing"), "category": "comment", "counts_as_caller": False,
                    })
                continue

            occ_kind = _classify_line_occurrence(raw_line, line_no, token, spans)
            if occ_kind in ("comment", "string"):
                dest = "comments" if occ_kind == "comment" else "strings"
                buckets[dest].append({
                    "file": rel_f, "line": line_no, "text": str(hit.get("text") or ""),
                    "enclosing": hit.get("enclosing"), "category": occ_kind, "counts_as_caller": False,
                })
                continue

            if target.file == rel_f and target.line_start == line_no and alias_of is None:
                continue
            if (rel_f, line_no) in confirmed_locs:
                continue
            if (rel_f, line_no) in unresolved_by_loc:
                item_u = dict(unresolved_by_loc[(rel_f, line_no)])
                item_u["text"] = str(hit.get("text") or "")
                item_u["enclosing"] = hit.get("enclosing")
                buckets["unresolved"].append(item_u)
                continue
            if alias_of is not None:
                buckets["aliases"].append({
                    "alias": token, "target": alias_of, "file": rel_f, "line": line_no,
                    "text": str(hit.get("text") or ""), "enclosing": hit.get("enclosing"),
                    "kind": "alias_reference",
                })
                continue
            buckets["text_only"].append({
                "file": rel_f, "line": line_no, "text": str(hit.get("text") or ""),
                "enclosing": hit.get("enclosing"), "category": "text_only",
            })

    _scan_token(bare_label)
    for alias_name in aliases_map:
        _scan_token(alias_name, alias_of=bare_label)

    seen_unresolved = {(u.get("file") or "", u.get("line")) for u in buckets["unresolved"]}
    for loc, u in unresolved_by_loc.items():
        if loc not in seen_unresolved:
            buckets["unresolved"].append(u)
    return buckets


def callers_json(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    depth: int = 1,
    limit: int = 200,
    cross_check: bool = False,
    source: SourcePolicy | None = None,
    text_limit: int = 100,
) -> dict[str, Any]:
    """Lấy danh sách caller cạnh `CALLS` (depth 1–3); khi `cross_check=True` đối chiếu thêm grep/alias/unresolved/config."""
    target = store.get_node(node_id)
    if target is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")
    source = source or SourcePolicy(root, store.last_exclude())
    model = ModelGraph(store, root, source=source)
    if not model.allows_node(node_id):
        raise protected_source()

    base = neighbors_json(store, node_id, {EdgeType.CALLS}, "in", depth, limit, source=source)
    if not cross_check:
        return model.filter(base)

    bare_label = target.label.removesuffix("()")
    node_by_id = {n["id"]: n for n in base.get("nodes") or [] if isinstance(n, dict) and n.get("id")}
    graph_calls: list[dict[str, Any]] = []
    confirmed_locs: set[tuple[str, int]] = set()
    for edge in base.get("edges") or []:
        if edge.get("type") != EdgeType.CALLS.value:
            continue
        ev = edge.get("evidence") or {}
        ev_file = ev.get("file") or (node_by_id.get(edge.get("source"), {}) or {}).get("file")
        ev_line = ev.get("line")
        if isinstance(ev_file, str) and isinstance(ev_line, int):
            confirmed_locs.add((ev_file, ev_line))
        graph_calls.append({
            "caller": node_by_id.get(edge.get("source")),
            "file": ev_file,
            "line": ev_line,
            "edge_id": edge.get("id"),
            "confidence": edge.get("confidence"),
            "category": "graph_calls",
        })

    aliases_map = _discover_aliases(root, source, bare_label, text_limit)
    unresolved_by_loc = _load_unresolved_cross_refs(
        store, source, model, [bare_label, *aliases_map.keys()], text_limit,
    )
    buckets = _classify_cross_check_grep(
        root, source, target, bare_label, aliases_map, confirmed_locs, unresolved_by_loc, text_limit,
    )

    result: dict[str, Any] = {
        **base,
        "cross_check": {
            "target": _node_dicts(store, [target], source)[0],
            "graph_caller_count": 0,
            "graph_calls": graph_calls,
            **buckets,
            "non_caller_count": 0,
            "summary": {},
        },
    }
    filtered = model.filter(result)
    cc = filtered.get("cross_check")
    if isinstance(cc, dict):
        f_edges = filtered.get("edges") or []
        f_has_self = any(e.get("source") == node_id and e.get("target") == node_id for e in f_edges)
        f_caller_nodes = [
            n for n in (filtered.get("nodes") or [])
            if isinstance(n, dict) and (n.get("id") != node_id or f_has_self)
        ]
        cc["graph_caller_count"] = len(f_caller_nodes)
        cc["non_caller_count"] = len(cc.get("comments") or []) + len(cc.get("strings") or [])
        cc["summary"] = {
            "graph_calls": len(cc.get("graph_calls") or []),
            "text_only": len(cc.get("text_only") or []),
            "aliases": len(cc.get("aliases") or []),
            "unresolved": len(cc.get("unresolved") or []),
            "comments": len(cc.get("comments") or []),
            "strings": len(cc.get("strings") or []),
            "config": len(cc.get("config") or []),
        }
    return filtered
