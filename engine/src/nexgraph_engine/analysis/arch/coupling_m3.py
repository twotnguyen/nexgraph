"""Phân tích liên kết hướng (`Ca`, `Ce`), độ bất ổn (`I`), vi phạm SDP và ma trận DSM (G022 B08)."""
from __future__ import annotations

import posixpath
import re
import sqlite3
import threading
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.arch.builder import build_view
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.core.text.sanitize import escape_display_identifier

CouplingScope = Literal["file", "module", "community", "symbol", "block"]

_VALID_SCOPES = frozenset({"file", "module", "community", "symbol", "block"})
_DEFAULT_RELATIONS = ("IMPORTS", "CALLS")
_DEFAULT_SYMBOL_RELATIONS = (
    "CALLS",
    "IMPORTS",
    "INHERITS",
    "IMPLEMENTS",
    "REFERENCES",
    "USES_TYPE",
    "DEPENDS_ON",
    "COMPOSES",
    "NAVIGATES_TO",
    "HTTP_CALLS",
    "HANDLES",
)
_ABSTRACT_RE = re.compile(
    r"\b(?:abstract|interface|protocol|abc\.ABC|ABC|Interface)\b",
    re.IGNORECASE,
)


def _module_of(rel_path: str) -> str:
    parent = posixpath.dirname(rel_path)
    return parent if parent else rel_path


def _resolve_keep_fn(
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
) -> Callable[[str], bool] | None:
    if source is not None and keep_file is not None:
        return lambda rel: source.allows(rel) and keep_file(rel)
    if source is not None:
        return source.allows
    return keep_file


def _resolve_relations(
    relations: Iterable[str] | str | None,
    scope: CouplingScope,
) -> tuple[str, ...]:
    if relations is None:
        return _DEFAULT_SYMBOL_RELATIONS if scope == "symbol" else _DEFAULT_RELATIONS
    if isinstance(relations, str):
        raw = [p.strip() for p in relations.split(",") if p.strip()]
    else:
        raw = [str(p).strip() for p in relations if str(p).strip()]
    if not raw:
        return _DEFAULT_SYMBOL_RELATIONS if scope == "symbol" else _DEFAULT_RELATIONS
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw:
        try:
            et = EdgeType(tok.upper()).value
        except ValueError as exc:
            raise ValueError(f"Loại quan hệ không hợp lệ: {tok}") from exc
        if et not in seen:
            seen.add(et)
            out.append(et)
    return tuple(sorted(out))


def _load_allowed_communities(
    conn: sqlite3.Connection,
    keep: Callable[[str], bool] | None,
) -> tuple[dict[int, str], dict[str, int]]:
    names = {int(r[0]): str(r[1]) for r in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc")}
    comm_files: dict[int, list[str]] = defaultdict(list)
    for rel, cid in conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.ma_khoi IS NOT NULL AND t.duong_dan_tuong_doi <> ?",
        (EXTERNAL_FILE,),
    ):
        comm_files[int(cid)].append(str(rel))

    allowed_names: dict[int, str] = {}
    file_to_comm: dict[str, int] = {}
    for cid, label in names.items():
        paths = comm_files.get(cid, [])
        if keep is not None and any(not keep(p) for p in paths):
            continue
        allowed_names[cid] = label
        for p in paths:
            file_to_comm[p] = cid
    return allowed_names, file_to_comm


_ABSTRACT_TYPE_KINDS = frozenset({"class", "type", "mixin", "enum", "interface", "trait"})


def _looks_like_interface_name(label: str) -> bool:
    """Nhận diện tên giao diện kiểu `IUserService` / `IRepository`, tránh từ viết tắt `IDGenerator` / `IPAddress`."""
    return len(label) >= 3 and label[0] == "I" and label[1].isupper() and label[2].islower()


def _collect_symbol_abstract_stats(
    conn: sqlite3.Connection,
    keep: Callable[[str], bool] | None,
) -> tuple[Counter[str], Counter[str], Counter[str], Counter[str]]:
    file_type_counts: Counter[str] = Counter()
    file_all_counts: Counter[str] = Counter()
    file_abstract_counts: Counter[str] = Counter()
    node_symbol_counts: Counter[str] = Counter()
    node_abstract_counts: Counter[str] = Counter()

    for kind, nid, label, sig, rel_path in conn.execute(
        "SELECT n.loai_nut, n.id_nut, n.nhan, n.chu_ky, t.duong_dan_tuong_doi"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('repository', 'directory', 'file')"
    ):
        rel_s = str(rel_path) if rel_path is not None else None
        if rel_s == EXTERNAL_FILE or (rel_s is not None and "://" in rel_s):
            continue
        if rel_s is not None and keep is not None and not keep(rel_s):
            continue
        kind_s = str(kind)
        lbl_s = str(label) if label else ""
        is_type_decl = kind_s in _ABSTRACT_TYPE_KINDS
        is_abs = bool(
            kind_s in ("mixin", "interface", "trait")
            or (is_type_decl and sig and _ABSTRACT_RE.search(str(sig)))
            or (is_type_decl and lbl_s and _looks_like_interface_name(lbl_s))
            or (is_type_decl and lbl_s and _ABSTRACT_RE.search(lbl_s))
        )
        if rel_s is not None:
            file_all_counts[rel_s] += 1
            if is_type_decl:
                file_type_counts[rel_s] += 1
            if is_abs:
                file_abstract_counts[rel_s] += 1
        node_symbol_counts[str(nid)] += 1
        if is_abs:
            node_abstract_counts[str(nid)] += 1
    file_symbol_counts: Counter[str] = Counter()
    for rel_s, total_all in file_all_counts.items():
        # Abstractness Martin (Na / Nc) chia theo số kiểu/lớp trong tệp; rơi về tổng ký hiệu khi tệp chỉ có hàm.
        file_symbol_counts[rel_s] = file_type_counts[rel_s] if file_type_counts[rel_s] > 0 else total_all
    return file_symbol_counts, file_abstract_counts, node_symbol_counts, node_abstract_counts


def _build_coupling_units(
    conn: sqlite3.Connection,
    *,
    eff_scope: CouplingScope,
    parent: str | None,
    root: Path | None,
    keep: Callable[[str], bool] | None,
    sanitize: bool,
) -> tuple[dict[str, dict[str, Any]], dict[str, str], dict[str, str]]:
    def _clean(text: str) -> str:
        return escape_display_identifier(text) if sanitize else text

    file_syms, file_abs, node_syms, node_abs = _collect_symbol_abstract_stats(conn, keep)
    modules_meta: dict[str, dict[str, Any]] = {}
    file_to_unit: dict[str, str] = {}
    node_to_unit: dict[str, str] = {}

    if eff_scope == "block":
        from nexgraph_engine.analysis.arch.builder import files_of_block

        view = build_view(conn, parent, root=root, keep_file=keep)
        for b in view.blocks:
            try:
                b_files = files_of_block(conn, b.id)
            except KeyError:
                b_files = []
            allowed_b_files = [f for f in b_files if f != EXTERNAL_FILE and (keep is None or keep(f))]
            modules_meta[b.id] = {
                "id": b.id,
                "label": _clean(b.label),
                "file_count": len(allowed_b_files),
                "symbol_count": b.symbols,
                "abstract_count": sum(file_abs[f] for f in allowed_b_files),
            }
            for f in allowed_b_files:
                file_to_unit[f] = b.id
        return modules_meta, file_to_unit, node_to_unit

    if eff_scope == "community":
        allowed_comms, file_to_comm = _load_allowed_communities(conn, keep)
        comm_file_sets: dict[int, set[str]] = defaultdict(set)
        for f, cid in file_to_comm.items():
            comm_file_sets[cid].add(f)
            file_to_unit[f] = f"com:{cid}"
        for cid, label in sorted(allowed_comms.items()):
            fset = comm_file_sets[cid]
            modules_meta[f"com:{cid}"] = {
                "id": f"com:{cid}",
                "label": _clean(label),
                "file_count": len(fset),
                "symbol_count": sum(file_syms[f] for f in fset),
                "abstract_count": sum(file_abs[f] for f in fset),
            }
        return modules_meta, file_to_unit, node_to_unit

    if eff_scope == "symbol":
        rows = conn.execute(
            "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut NOT IN ('repository', 'directory', 'file')"
            " ORDER BY n.ma_nut"
        ).fetchall()
        if not rows:
            rows = conn.execute(
                "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi"
                " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.loai_nut NOT IN ('repository', 'directory')"
                " ORDER BY n.ma_nut"
            ).fetchall()
        for r in rows:
            rel_s = str(r[2]) if r[2] is not None else None
            if rel_s == EXTERNAL_FILE or (rel_s is not None and keep is not None and not keep(rel_s)):
                continue
            nid = str(r[0])
            node_to_unit[nid] = nid
            modules_meta[nid] = {
                "id": nid,
                "label": _clean(str(r[1])),
                "file_count": 1 if rel_s else 0,
                "symbol_count": max(1, node_syms[nid]),
                "abstract_count": node_abs[nid],
            }
        return modules_meta, file_to_unit, node_to_unit

    for (rel,) in conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi <> ? ORDER BY duong_dan_tuong_doi",
        (EXTERNAL_FILE,),
    ):
        rel_s = str(rel)
        if keep is not None and not keep(rel_s):
            continue
        uid = rel_s if eff_scope == "file" else _module_of(rel_s)
        file_to_unit[rel_s] = uid
        entry = modules_meta.setdefault(uid, {
            "id": uid,
            "label": _clean(posixpath.basename(uid) or uid) if eff_scope == "file" else _clean(uid.rsplit("/", 1)[-1] or uid),
            "file_count": 0,
            "symbol_count": 0,
            "abstract_count": 0,
        })
        entry["file_count"] += 1
        entry["symbol_count"] += file_syms[rel_s]
        entry["abstract_count"] += file_abs[rel_s]
    return modules_meta, file_to_unit, node_to_unit


def _collect_coupling_edges(
    conn: sqlite3.Connection,
    *,
    eff_scope: CouplingScope,
    resolved_rels: tuple[str, ...],
    modules_meta: dict[str, dict[str, Any]],
    file_to_unit: dict[str, str],
    node_to_unit: dict[str, str],
    keep: Callable[[str], bool] | None,
    sanitize: bool,
    max_sample_edges: int,
) -> tuple[dict[str, set[str]], dict[str, set[str]], dict[tuple[str, str], Counter[str]], dict[tuple[str, str], list[dict[str, Any]]]]:
    out_neighbors: dict[str, set[str]] = defaultdict(set)
    in_neighbors: dict[str, set[str]] = defaultdict(set)
    cell_types: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    cell_samples: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    seen_unique_edges: set[tuple[str, str, str, str, str, int | None, int | None]] = set()

    if not resolved_rels or not modules_meta:
        return out_neighbors, in_neighbors, cell_types, cell_samples

    marks = ",".join("?" * len(resolved_rels))
    edge_rows = conn.execute(
        "SELECT c.ma_canh, c.loai_canh, c.dong_bang_chung, c.cot_bang_chung,"
        " ns.id_nut AS src_id, nd.id_nut AS dst_id,"
        " ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({marks})"
        " ORDER BY c.ma_canh",
        resolved_rels,
    ).fetchall()

    for r in edge_rows:
        src_file = str(r["src_file"]) if r["src_file"] is not None else None
        dst_file = str(r["dst_file"]) if r["dst_file"] is not None else None
        if src_file == EXTERNAL_FILE or dst_file == EXTERNAL_FILE:
            continue
        if keep is not None and ((src_file and not keep(src_file)) or (dst_file and not keep(dst_file))):
            continue
        if eff_scope == "symbol":
            u, v = node_to_unit.get(str(r["src_id"])), node_to_unit.get(str(r["dst_id"]))
        elif src_file and dst_file:
            u, v = file_to_unit.get(src_file), file_to_unit.get(dst_file)
        else:
            continue
        if not u or not v or u == v or u not in modules_meta or v not in modules_meta:
            continue

        etype = str(r["loai_canh"])
        ev_line = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
        ev_col = int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None
        dedup_key = (u, v, str(r["src_id"]), str(r["dst_id"]), etype, ev_line, ev_col)
        if dedup_key in seen_unique_edges:
            continue
        seen_unique_edges.add(dedup_key)

        out_neighbors[u].add(v)
        in_neighbors[v].add(u)
        cell_types[(u, v)][etype] += 1
        if len(cell_samples[(u, v)]) < max_sample_edges:
            clean_file = escape_display_identifier(src_file) if (sanitize and src_file is not None) else src_file
            cell_samples[(u, v)].append({"file": clean_file, "line": ev_line, "relation": etype})

    return out_neighbors, in_neighbors, cell_types, cell_samples


def compute_coupling_report(
    conn: sqlite3.Connection,
    *,
    scope: CouplingScope | str = "module",
    parent: str | None = None,
    root: Path | None = None,
    relations: Iterable[str] | str | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    max_sample_edges: int = 20,
    cancel_event: threading.Event | None = None,
    snapshot_label: str | None = None,
) -> dict[str, Any]:
    """Tính `Ca`, `Ce`, độ bất ổn `instability` (`null` khi `Ca + Ce == 0`), vi phạm SDP và ma trận DSM."""
    if scope not in _VALID_SCOPES:
        raise ValueError(f"Phạm vi coupling không hợp lệ: {scope!r}")

    eff_scope: CouplingScope = scope  # type: ignore[assignment]
    if cancel_event is not None and cancel_event.is_set():
        return {
            "scope": eff_scope,
            "delta_convention": "from_minus_to",
            "modules": [],
            "cells": [],
            "sdp_violations": [],
            "snapshot_label": snapshot_label,
            "cancelled": True,
        }

    keep = _resolve_keep_fn(source, keep_file)
    sanitize = source is not None
    resolved_rels = _resolve_relations(relations, eff_scope)
    modules_meta, file_to_unit, node_to_unit = _build_coupling_units(
        conn, eff_scope=eff_scope, parent=parent, root=root, keep=keep, sanitize=sanitize,
    )

    if cancel_event is not None and cancel_event.is_set():
        return {
            "scope": eff_scope,
            "delta_convention": "from_minus_to",
            "modules": [],
            "cells": [],
            "sdp_violations": [],
            "snapshot_label": snapshot_label,
            "cancelled": True,
        }

    out_neighbors, in_neighbors, cell_types, cell_samples = _collect_coupling_edges(
        conn,
        eff_scope=eff_scope,
        resolved_rels=resolved_rels,
        modules_meta=modules_meta,
        file_to_unit=file_to_unit,
        node_to_unit=node_to_unit,
        keep=keep,
        sanitize=sanitize,
        max_sample_edges=max_sample_edges,
    )

    instability_by_id: dict[str, float | None] = {}
    modules_out: list[dict[str, Any]] = []
    for uid in sorted(modules_meta):
        meta_u = modules_meta[uid]
        ca = len(in_neighbors.get(uid, ()))
        ce = len(out_neighbors.get(uid, ()))
        denom = ca + ce
        instability: float | None = (ce / denom) if denom > 0 else None
        instability_by_id[uid] = instability

        sym_cnt = int(meta_u["symbol_count"])
        abs_cnt = int(meta_u["abstract_count"])
        abstractness: float | None = (abs_cnt / sym_cnt) if sym_cnt > 0 else None
        distance: float | None = (
            abs(abstractness + instability - 1.0)
            if abstractness is not None and instability is not None
            else None
        )

        modules_out.append({
            "id": uid,
            "label": meta_u["label"],
            "ca": ca,
            "ce": ce,
            "instability": instability,
            "abstractness": abstractness,
            "distance_from_main_sequence": distance,
            "file_count": int(meta_u["file_count"]),
            "symbol_count": sym_cnt,
        })

    cells_out: list[dict[str, Any]] = []
    sdp_violations: list[dict[str, Any]] = []
    for (u, v) in sorted(cell_types):
        counts = cell_types[(u, v)]
        i_from = instability_by_id.get(u)
        i_to = instability_by_id.get(v)
        delta = (i_from - i_to) if (i_from is not None and i_to is not None) else None
        sdp_violation = bool(i_from is not None and i_to is not None and i_from < i_to)
        cell = {
            "from": u,
            "to": v,
            "edge_count": int(sum(counts.values())),
            "types": dict(sorted(counts.items())),
            "instability_delta": delta,
            "sdp_violation": sdp_violation,
            "sample_edges": cell_samples[(u, v)],
        }
        cells_out.append(cell)
        if sdp_violation:
            sdp_violations.append(cell)

    sdp_violations.sort(
        key=lambda c: (c["instability_delta"] if c["instability_delta"] is not None else 0.0, c["from"], c["to"])
    )

    return {
        "scope": eff_scope,
        "delta_convention": "from_minus_to",
        "modules": modules_out,
        "cells": cells_out,
        "sdp_violations": sdp_violations,
        "snapshot_label": snapshot_label,
        "cancelled": False,
    }
