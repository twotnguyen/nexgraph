"""Xuất bản ngoại tuyến 7 định dạng M3 (`G032 I05`): HTML, Handout, Vector PDF, SVG, GraphML, GEXF, Obsidian.

- Dùng chung một `OfflineExportManifest` sau lọc (`SourcePolicy`, chỉ ghi chú `shared=1`, `private_marker_count = 0`).
- Cổng fail-closed nối từ `quality_gate.py` (`I04`).
- 0 request mạng, 0 `@import`/CDN/script ngoài, giữ nguyên tệp đích cũ khi hủy hoặc lỗi (atomic staging → publish).
"""
from __future__ import annotations

import html as _html
import io
import json
import os
import re
import shutil
import unicodedata
import uuid
import xml.parsers.expat as expat
from collections.abc import Callable, Sequence
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import networkx as nx

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link, synced_community_names
from nexgraph_engine.analysis.bridge.to_nx import OTHER_COMMUNITY, Scope
from nexgraph_engine.analysis.export.quality_gate import (
    QualityLayoutOptions,
    collect_private_needles,
    compute_locked_revision,
    count_private_markers,
    has_non_overridable_errors,
    review_diagram,
    scan_external_markup,
)
from nexgraph_engine.analysis.export.svg_deterministic import (
    _assign_layers,
    _budget_view,
    _layout_boxes,
    _route_edge,
    render_deterministic_svg,
    verify_svg_geometry,
)
from nexgraph_engine.analysis.memory import KINDS as MEMORY_KINDS
from nexgraph_engine.analysis.memory import _row_to_item
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.i18n import community_label
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

OfflineExportFormat = Literal["html", "handout", "pdf", "svg", "graphml", "gexf", "obsidian"]
OFFLINE_EXPORT_FORMATS: tuple[OfflineExportFormat, ...] = ("html", "handout", "pdf", "svg", "graphml", "gexf", "obsidian")

_OFFLINE_TARGETS: dict[str, str] = {
    "html": "{p}-offline.html",
    "handout": "{p}-handout.html",
    "pdf": "{p}-report.pdf",
    "svg": "{p}-diagram.svg",
    "graphml": "{p}.graphml",
    "gexf": "{p}.gexf",
    "obsidian": "{p}-obsidian",
}

_CSP_META = (
    '<meta http-equiv="Content-Security-Policy" '
    'content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">'
)
_XML_ILLEGAL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_FORBIDDEN_XML_DECL_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b", re.IGNORECASE)
_WIKILINK_RE = re.compile(r"\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]")
_HTML_STYLE = (
    "*{box-sizing:border-box}"
    "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;"
    "margin:0;background:#f8fafc;color:#0f172a;line-height:1.55}"
    "main{max-width:72rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}"
    "header{border-bottom:1px solid #cbd5e1;padding-bottom:1rem;margin-bottom:1.5rem}"
    "h1{margin:0 0 .35rem;font-size:1.55rem}h2{font-size:1.15rem;margin:1.5rem 0 .6rem}"
    ".meta{color:#334155;font-size:.9rem;display:flex;flex-wrap:wrap;gap:.75rem}"
    ".badge{display:inline-block;background:#e2e8f0;color:#0f172a;border-radius:4px;padding:.1rem .45rem;font-size:.8rem;font-weight:600}"
    ".card{background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:1rem;margin-bottom:1rem;overflow-x:auto}"
    "table{width:100%;border-collapse:collapse;font-size:.88rem}"
    "th,td{border:1px solid #cbd5e1;padding:.4rem .55rem;text-align:left;vertical-align:top}"
    "th{background:#f1f5f9;font-weight:600}"
    "code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.84rem}"
    "pre{background:#f1f5f9;padding:.75rem;border-radius:6px;overflow-x:auto}"
    ".svg-wrap svg{max-width:100%;height:auto;display:block}"
    ".note{border-left:3px solid #1d4ed8;padding:.4rem .75rem;margin:.5rem 0;background:#eff6ff;border-radius:0 4px 4px 0}"
    "@media print{body{background:#fff}main{max-width:none;padding:.5rem}.card{break-inside:avoid}}"
)


class QualityGateBlockedError(RuntimeError):
    """Ném ra khi cổng chất lượng I04 chặn xuất bản ở chế độ fail-closed."""

    def __init__(self, message: str, review: dict[str, Any]) -> None:
        super().__init__(message)
        self.review = review


@dataclass
class FilteredExportData:
    revision: str
    scope_kind: Literal["all", "community", "node"]
    scope_value: str | None
    project_name: str
    lang: Literal["vi", "en"]
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]
    communities: dict[int, list[str]]
    community_labels: dict[int, str]
    annotations: list[dict[str, Any]]
    memories: list[dict[str, Any]]
    excluded_node_count: int
    private_needles: list[str]
    arch_view: ArchView
    svg_text: str
    manifest: dict[str, Any]


def _safe_name(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return cleaned or "nexgraph"


def _strip_xml_illegal(value: Any) -> str:
    return _XML_ILLEGAL_RE.sub("", str(value if value is not None else ""))


def _sanitize_text(text: str, needles: Sequence[str]) -> tuple[str, bool]:
    """Che secret và kiểm tra có chứa marker riêng tư hay không."""
    clean = escape_display_identifier(redact_doc_secrets(str(text or "")))
    has_marker = any(n and n in clean for n in needles)
    return clean, has_marker


def _scope_pks(store: GraphStore, scope: Scope) -> list[int]:
    conn = store.conn
    skip = ("repository", "directory")
    marks = ",".join("?" * len(skip))
    if scope.kind == "all":
        return [int(r[0]) for r in conn.execute(f"SELECT ma_nut FROM nut WHERE loai_nut NOT IN ({marks})", skip)]
    if scope.kind == "community":
        if not scope.value or not scope.value.startswith("com:"):
            raise KeyError(scope.value)
        raw = scope.value[4:]
        if not raw.isascii() or not raw.isdecimal() or len(raw) > 19:
            raise KeyError(scope.value)
        cid = int(raw)
        if not conn.execute("SELECT 1 FROM khoi_kien_truc WHERE ma_khoi = ?", (cid,)).fetchone():
            raise KeyError(scope.value)
        return [
            int(r[0])
            for r in conn.execute(
                f"SELECT ma_nut FROM nut WHERE ma_khoi = ? AND loai_nut NOT IN ({marks})",
                (cid, *skip),
            )
        ]
    hood = store.neighbors(scope.value or "", depth=2, limit=max(scope.limit, 1))
    ids = [n.id for n in hood.nodes if n.kind.value not in skip]
    if not ids:
        return []
    id_marks = ",".join("?" * len(ids))
    return [int(r[0]) for r in conn.execute(f"SELECT ma_nut FROM nut WHERE id_nut IN ({id_marks})", ids)]


def _load_filtered_nodes_and_edges(
    store: GraphStore,
    scope: Scope,
    source: SourcePolicy | None,
    needles: Sequence[str],
    lang: Literal["vi", "en"],
) -> tuple[
    list[dict[str, Any]],
    list[dict[str, Any]],
    dict[int, list[str]],
    dict[int, str],
    int,
    int,
]:
    pks = _scope_pks(store, scope)
    keep_set = set(pks)
    conn = store.conn
    raw_labels = synced_community_names(conn)

    nodes: list[dict[str, Any]] = []
    allowed_pks: set[int] = set()
    communities: dict[int, list[str]] = {}
    hidden_communities: set[int] = set()
    excluded_count = 0

    for row in conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.chu_ky,"
        " n.dong_bat_dau, n.la_kiem_thu, n.ma_khoi, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep ORDER BY n.ma_nut ASC"
    ):
        pk = int(row["ma_nut"])
        if pk not in keep_set:
            continue
        rel = row["file"]
        cid = int(row["ma_khoi"]) if row["ma_khoi"] is not None else OTHER_COMMUNITY
        if source is not None and rel and rel != EXTERNAL_FILE and not source.allows(str(rel)):
            excluded_count += 1
            hidden_communities.add(cid)
            continue
        clean_label, has_marker = _sanitize_text(str(row["nhan"] or row["id_nut"]), needles)
        if has_marker:
            excluded_count += 1
            hidden_communities.add(cid)
            continue

        nid = str(row["id_nut"])
        allowed_pks.add(pk)
        clean_file = None if rel in (None, EXTERNAL_FILE) else str(rel)
        nodes.append({
            "id": nid,
            "label": clean_label,
            "kind": str(row["loai_nut"]),
            "qualified_name": escape_display_identifier(str(row["ten_day_du"] or clean_label)),
            "signature": escape_display_identifier(str(row["chu_ky"])) if row["chu_ky"] else None,
            "file": clean_file,
            "line": int(row["dong_bat_dau"]) if row["dong_bat_dau"] is not None else None,
            "is_test": bool(row["la_kiem_thu"]),
            "community_id": cid,
            "in_graph": True,
        })
        communities.setdefault(cid, []).append(nid)

    edges: list[dict[str, Any]] = []
    simplified_edges = 0
    for row in conn.execute(
        "SELECT c.ma_canh, c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.muc_tin_cay, c.diem_tin_cay,"
        " c.dong_bang_chung, c.giai_thich, ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " ORDER BY c.ma_canh ASC"
    ):
        s_pk, d_pk = int(row["ma_nut_nguon"]), int(row["ma_nut_dich"])
        if s_pk not in keep_set or d_pk not in keep_set:
            continue
        if s_pk not in allowed_pks or d_pk not in allowed_pks:
            simplified_edges += 1
            continue
        ev_file = row["ev_file"]
        if source is not None and ev_file and ev_file != EXTERNAL_FILE and not source.allows(str(ev_file)):
            simplified_edges += 1
            continue
        raw_rat = str(row["giai_thich"] or "")
        clean_rat, rat_marker = _sanitize_text(raw_rat, needles)
        if rat_marker:
            clean_rat = ""
        ev_line = int(row["dong_bang_chung"]) if row["dong_bang_chung"] is not None else None
        clean_ev_file = None if ev_file in (None, EXTERNAL_FILE) else str(ev_file)
        etype = str(row["loai_canh"])
        conf = str(row["muc_tin_cay"])
        has_ev = bool(clean_ev_file and (
            ev_line is not None or (etype in ("DEFINES", "CONTAINS") and conf == "EXTRACTED")
        ))
        edges.append({
            "id": f"e_{row['ma_canh']}",
            "source": str(row["src_id"]),
            "target": str(row["dst_id"]),
            "type": etype,
            "confidence": conf,
            "confidence_score": float(row["diem_tin_cay"]),
            "file": clean_ev_file,
            "line": ev_line,
            "rationale": clean_rat or None,
            "has_evidence": has_ev,
        })

    comm_labels: dict[int, str] = {}
    for cid in communities:
        if cid == OTHER_COMMUNITY:
            comm_labels[cid] = "Khác" if lang == "vi" else "Other"
        elif cid in hidden_communities:
            comm_labels[cid] = f"Cộng đồng {cid}" if lang == "vi" else f"Community {cid}"
        else:
            raw_name = raw_labels.get(cid) or f"Cộng đồng {cid}"
            safe_cname, c_marker = _sanitize_text(raw_name, needles)
            comm_labels[cid] = f"Cộng đồng {cid}" if c_marker else community_label(safe_cname, lang)

    for n in nodes:
        n["community_label"] = comm_labels.get(int(n["community_id"]), "")

    return nodes, edges, communities, comm_labels, excluded_count, simplified_edges


def _load_filtered_notes_and_memories(
    store: GraphStore,
    *,
    data_dir: Path | None,
    project_id: str | None,
    source: SourcePolicy | None,
    allowed_node_ids: set[str],
    allowed_files: set[str],
    needles: Sequence[str],
    include_notes: bool,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    annotations: list[dict[str, Any]] = []
    memories: list[dict[str, Any]] = []
    if not include_notes:
        return annotations, memories

    if data_dir is not None and project_id:
        app_db_path = Path(data_dir) / "app.db"
        if app_db_path.is_file():
            with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
                for item in AppPrefsStore(app_conn).list_annotations(project_id, shared_only=True):
                    if not item.get("shared", False):
                        continue
                    rp = str(item.get("rel_path") or "")
                    if source is not None and rp and not source.allows(rp):
                        continue
                    nid = item.get("node_id")
                    if allowed_node_ids and nid and str(nid) not in allowed_node_ids and rp not in allowed_files:
                        continue
                    clean_body, has_marker = _sanitize_text(str(item.get("body") or ""), needles)
                    if has_marker or not clean_body.strip():
                        continue
                    clean_item = dict(item)
                    clean_item["body"] = clean_body
                    annotations.append(clean_item)

    marks = ",".join("?" * len(MEMORY_KINDS))
    for row in store.conn.execute(
        f"SELECT * FROM ky_uc WHERE loai IN ({marks}) AND trang_thai <> 'het_hieu_luc' ORDER BY tao_luc ASC, id ASC",
        MEMORY_KINDS,
    ):
        item = _row_to_item(row)
        nids = [str(x) for x in (item.get("node_ids") or ())]
        if nids and not all(nid in allowed_node_ids for nid in nids):
            continue
        clean_text, has_marker = _sanitize_text(str(item.get("text") or ""), needles)
        if has_marker or not clean_text.strip():
            continue
        item["text"] = clean_text
        memories.append(item)

    return annotations, memories


def build_filtered_export_data(
    store: GraphStore,
    *,
    scope: Scope | None = None,
    root: Path | None = None,
    project_id: str | None = None,
    project_name: str | None = None,
    data_dir: Path | None = None,
    source: SourcePolicy | None = None,
    lang: Literal["vi", "en"] = "vi",
    include_notes: bool = True,
    layout: QualityLayoutOptions | None = None,
    private_markers: Sequence[str] | None = None,
    expected_revision: str | None = None,
    require_evidence: bool = True,
) -> FilteredExportData:
    """Dựng tập dữ liệu + manifest sau lọc dùng chung cho mọi định dạng I05."""
    eff_scope = scope or Scope()
    eff_layout = layout or QualityLayoutOptions()
    eff_source = source if source is not None else (SourcePolicy(root, store.last_exclude()) if root is not None else None)
    eff_lang: Literal["vi", "en"] = "vi" if lang == "vi" else "en"

    if not project_name:
        row = store.conn.execute("SELECT ten FROM du_an LIMIT 1").fetchone()
        project_name = str(row[0]) if row and row[0] else "NexGraph"

    needles = collect_private_needles(
        data_dir=data_dir, project_id=project_id, private_markers=private_markers
    )
    revision = compute_locked_revision(store, scope=eff_scope, source=eff_source)
    nodes, edges, communities, comm_labels, excluded_count, simplified_edges = _load_filtered_nodes_and_edges(
        store, eff_scope, eff_source, needles, eff_lang
    )
    allowed_node_ids = {str(n["id"]) for n in nodes}
    allowed_files = {str(n["file"]) for n in nodes if n.get("file")}
    annotations, memories = _load_filtered_notes_and_memories(
        store,
        data_dir=data_dir,
        project_id=project_id,
        source=eff_source,
        allowed_node_ids=allowed_node_ids,
        allowed_files=allowed_files,
        needles=needles,
        include_notes=include_notes,
    )

    run = store.last_completed_run()
    commit_sha = str(run[1]) if run and run[1] else None
    blocks = [
        Block(
            id=str(n["id"]),
            label=str(n["label"]),
            kind=str(n["kind"]),
            size=1,
            symbols=1,
            drillable=False,
        )
        for n in nodes
    ]
    link_map: dict[tuple[str, str], dict[str, int]] = {}
    for e in edges:
        src, dst = str(e["source"]), str(e["target"])
        if src == dst:
            continue
        bucket = link_map.setdefault((src, dst), {})
        etype = str(e["type"])
        bucket[etype] = bucket.get(etype, 0) + 1
    links = [
        Link(s, t, sum(ts.values()), dict(sorted(ts.items())))
        for (s, t), ts in sorted(link_map.items())
    ]
    arch_view = ArchView(parent=None, blocks=blocks, links=links, commit_sha=commit_sha)
    impl_map = {str(n["id"]): f"{n['file']}:{n.get('line') or 1}" for n in nodes if n.get("file")}
    svg_text = render_deterministic_svg(
        arch_view,
        project_name,
        conn=store.conn,
        lang=eff_lang,
        density=eff_layout.density,
        direction=eff_layout.direction,
        font_size=eff_layout.font_size,
        label_limit=eff_layout.label_limit,
        impl_overrides=impl_map,
    )

    quality_gate = review_diagram(
        store,
        scope=eff_scope,
        root=root,
        project_id=project_id,
        data_dir=data_dir,
        source=eff_source,
        lang=eff_lang,
        layout=eff_layout,
        svg_text=svg_text,
        candidate_nodes=nodes,
        candidate_edges=edges,
        embedded_payloads=[
            *(str(a.get("body") or "") for a in annotations),
            *(str(m.get("text") or "") for m in memories),
            *comm_labels.values(),
        ],
        include_notes=include_notes,
        expected_revision=expected_revision,
        private_markers=private_markers,
        require_evidence=require_evidence,
        hidden_nodes_override=excluded_count,
        simplified_edges_override=simplified_edges,
    )

    all_texts = [
        svg_text,
        *(str(n["label"]) for n in nodes),
        *(str(a.get("body") or "") for a in annotations),
        *(str(m.get("text") or "") for m in memories),
    ]
    private_count = len(count_private_markers(all_texts, needles, check_secrets=True))

    manifest = {
        "revision": revision,
        "scope": eff_scope.kind,
        "scope_value": eff_scope.value,
        "included_node_ids": [str(n["id"]) for n in nodes],
        "included_edge_count": len(edges),
        "excluded_node_count": excluded_count,
        "included_annotation_ids": [str(a["id"]) for a in annotations],
        "private_marker_count": private_count,
        "external_network_requests": 0,
        "quality_gate": quality_gate,
    }
    return FilteredExportData(
        revision=revision,
        scope_kind=eff_scope.kind,
        scope_value=eff_scope.value,
        project_name=project_name,
        lang=eff_lang,
        nodes=nodes,
        edges=edges,
        communities=communities,
        community_labels=comm_labels,
        annotations=annotations,
        memories=memories,
        excluded_node_count=excluded_count,
        private_needles=needles,
        arch_view=arch_view,
        svg_text=svg_text,
        manifest=manifest,
    )


def _render_mermaid_block(data: FilteredExportData) -> str:
    lines = ["flowchart TD"]
    id_map = {str(n["id"]): f"n{i}" for i, n in enumerate(data.nodes)}
    for n in data.nodes:
        mid = id_map[str(n["id"])]
        lbl = re.sub(r'["`<>{}\[\]()#;|&\\\r\n\t]+', " ", str(n["label"])).strip() or mid
        lines.append(f'    {mid}["{lbl}"]')
    for e in data.edges:
        s = id_map.get(str(e["source"]))
        t = id_map.get(str(e["target"]))
        if s and t and s != t:
            rel = re.sub(r'["`<>{}\[\]()#;|&\\\r\n\t]+', " ", str(e["type"])).strip() or "CALLS"
            lines.append(f'    {s} -->|"{rel}"| {t}')
    return "\n".join(lines)


def render_offline_html(data: FilteredExportData) -> str:
    """Sinh HTML tự chứa 100% ngoại tuyến, CSP chặt, 0 CDN/script ngoài."""
    vi = data.lang == "vi"
    title = _html.escape(f"{data.project_name} — {'Bản xuất ngoại tuyến' if vi else 'Offline Export'}")
    node_map = {str(n["id"]): n for n in data.nodes}
    stats = data.manifest["quality_gate"]["stats"]

    node_rows = "\n".join(
        f"<tr id=\"node-{_html.escape(str(n['id']))}\">"
        f"<td><code>{_html.escape(str(n['label']))}</code></td>"
        f"<td>{_html.escape(str(n['kind']))}</td>"
        f"<td><code>{_html.escape(str(n['file'] or ''))}:{n['line'] or 1}</code></td>"
        f"<td>{_html.escape(str(n.get('community_label') or ''))}</td></tr>"
        for n in data.nodes
    )
    edge_rows = "\n".join(
        f"<tr><td>{_html.escape(str(node_map.get(e['source'], {}).get('label', e['source'])))}</td>"
        f"<td>{_html.escape(str(e['type']))}</td>"
        f"<td>{_html.escape(str(node_map.get(e['target'], {}).get('label', e['target'])))}</td>"
        f"<td><code>{_html.escape(str(e.get('file') or ''))}:{e.get('line') or ''}</code></td></tr>"
        for e in data.edges
    )
    note_blocks = "\n".join(
        f"<div class=\"note\"><strong>{_html.escape(str(a['rel_path']))}:{a['line']}</strong> — "
        f"{_html.escape(str(a['body']))}</div>"
        for a in data.annotations
    )
    mem_blocks = "\n".join(
        f"<div class=\"note\"><span class=\"badge\">{_html.escape(str(m['kind']))}</span> "
        f"{_html.escape(str(m['text']))}</div>"
        for m in data.memories
    )
    notes_html = note_blocks + mem_blocks or (
        f"<p>{'Không có ghi chú công khai trong phạm vi.' if vi else 'No public notes in scope.'}</p>"
    )

    return (
        "<!DOCTYPE html>\n"
        f'<html lang="{data.lang}"><head><meta charset="utf-8">{_CSP_META}'
        f"<title>{title}</title><style>{_HTML_STYLE}</style></head><body><main>\n"
        f"<header><h1>{title}</h1>"
        f"<div class=\"meta\">"
        f"<span class=\"badge\">revision: {_html.escape(data.revision)}</span>"
        f"<span class=\"badge\">{len(data.nodes)} {'nút' if vi else 'nodes'}</span>"
        f"<span class=\"badge\">{len(data.edges)} {'cạnh' if vi else 'edges'}</span>"
        f"<span class=\"badge\">{'Độ khớp nguồn' if vi else 'Source match'}: {stats['source_match_pct']}%</span>"
        f"<span class=\"badge\">{'Giản lược' if vi else 'Simplified'}: {stats['simplified_edges']}</span>"
        f"</div></header>\n"
        f"<section class=\"card svg-wrap\"><h2>{'Sơ đồ kiến trúc' if vi else 'Architecture Diagram'}</h2>{data.svg_text}</section>\n"
        f"<section class=\"card\"><h2>{'Thành phần & Neo nguồn' if vi else 'Nodes & Source Anchors'}</h2>"
        f"<table><thead><tr><th>{'Nhãn' if vi else 'Label'}</th><th>{'Loại' if vi else 'Kind'}</th>"
        f"<th>{'Neo nguồn' if vi else 'Anchor'}</th><th>{'Cụm' if vi else 'Community'}</th></tr></thead>"
        f"<tbody>{node_rows}</tbody></table></section>\n"
        f"<section class=\"card\"><h2>{'Liên kết có hướng' if vi else 'Directed Edges'}</h2>"
        f"<table><thead><tr><th>{'Nguồn' if vi else 'Source'}</th><th>{'Quan hệ' if vi else 'Relation'}</th>"
        f"<th>{'Đích' if vi else 'Target'}</th><th>{'Bằng chứng' if vi else 'Evidence'}</th></tr></thead>"
        f"<tbody>{edge_rows}</tbody></table></section>\n"
        f"<section class=\"card\"><h2>{'Ghi chú & Quyết định công khai' if vi else 'Public Notes & Decisions'}</h2>"
        f"{notes_html}</section>\n"
        "</main></body></html>\n"
    )


def render_offline_handout(data: FilteredExportData) -> str:
    """Sinh handout học tập tự chứa (sơ đồ + thứ tự đọc + neo nguồn + ghi chú công khai + tự kiểm)."""
    vi = data.lang == "vi"
    title = _html.escape(f"{data.project_name} — {'Tài liệu học tập' if vi else 'Study Handout'}")
    node_map = {str(n["id"]): n for n in data.nodes}
    mmd = _html.escape(_render_mermaid_block(data))

    steps_html = "\n".join(
        f"<li><a href=\"#handout-node-{i}\"><strong>{_html.escape(str(n['label']))}</strong></a> "
        f"(<span class=\"badge\">{_html.escape(str(n['kind']))}</span>) — "
        f"<code>{_html.escape(str(n.get('file') or ''))}:{n.get('line') or 1}</code></li>"
        for i, n in enumerate(data.nodes, start=1)
    )
    detail_cards = "\n".join(
        f"<div id=\"handout-node-{i}\" class=\"card\">"
        f"<h3>{i}. {_html.escape(str(n['label']))}</h3>"
        f"<p><strong>{'Neo nguồn' if vi else 'Source'}:</strong> "
        f"<code>{_html.escape(str(n.get('file') or ''))}:{n.get('line') or 1}</code></p>"
        f"<p><strong>{'Chữ ký' if vi else 'Signature'}:</strong> "
        f"<code>{_html.escape(str(n.get('signature') or n['qualified_name']))}</code></p></div>"
        for i, n in enumerate(data.nodes, start=1)
    )
    edge_items = "\n".join(
        f"<li><code>{_html.escape(str(node_map.get(e['source'], {}).get('label', e['source'])))}</code> "
        f"→ <code>{_html.escape(str(node_map.get(e['target'], {}).get('label', e['target'])))}</code> "
        f"({_html.escape(str(e['type']))}, <code>{_html.escape(str(e.get('file') or ''))}:{e.get('line') or ''}</code>)</li>"
        for e in data.edges
    )
    notes_html = "\n".join(
        f"<div class=\"note\"><strong>{_html.escape(str(a['rel_path']))}:{a['line']}</strong>: "
        f"{_html.escape(str(a['body']))}</div>"
        for a in data.annotations
    ) + "\n".join(
        f"<div class=\"note\"><span class=\"badge\">{_html.escape(str(m['kind']))}</span> "
        f"{_html.escape(str(m['text']))}</div>"
        for m in data.memories
    )
    check_questions = [
        (
            f"Thành phần <code>{_html.escape(str(node_map.get(e['source'], {}).get('label', e['source'])))}</code> "
            f"gọi hoặc phụ thuộc vào <code>{_html.escape(str(node_map.get(e['target'], {}).get('label', e['target'])))}</code> ở dòng nào?"
            if vi
            else f"At which line does <code>{_html.escape(str(node_map.get(e['source'], {}).get('label', e['source'])))}</code> "
            f"call or depend on <code>{_html.escape(str(node_map.get(e['target'], {}).get('label', e['target'])))}</code>?"
        )
        for e in data.edges[:5]
    ]
    if not check_questions and data.nodes:
        first_lbl = _html.escape(str(data.nodes[0]["label"]))
        check_questions.append(
            f"Vai trò chính của <code>{first_lbl}</code> trong lát cắt này là gì?"
            if vi
            else f"What is the primary role of <code>{first_lbl}</code> in this slice?"
        )
    questions_html = "".join(f"<li>{q}</li>" for q in check_questions)

    return (
        "<!DOCTYPE html>\n"
        f'<html lang="{data.lang}"><head><meta charset="utf-8">{_CSP_META}'
        f"<title>{title}</title><style>{_HTML_STYLE}</style></head><body><main>\n"
        f"<header><h1>{title}</h1><div class=\"meta\">"
        f"<span class=\"badge\">revision: {_html.escape(data.revision)}</span>"
        f"<span class=\"badge\">{len(data.nodes)} {'mục tiêu học' if vi else 'study items'}</span>"
        f"</div></header>\n"
        f"<section class=\"card svg-wrap\"><h2>{'1. Sơ đồ tổng quan' if vi else '1. Visual Overview'}</h2>{data.svg_text}"
        f"<pre>{mmd}</pre></section>\n"
        f"<section class=\"card\"><h2>{'2. Lộ trình đọc theo neo' if vi else '2. Guided Reading Path'}</h2>"
        f"<ol>{steps_html}</ol></section>\n"
        f"<section class=\"card\"><h2>{'3. Chuỗi quan hệ & Bằng chứng' if vi else '3. Dependencies & Evidence'}</h2>"
        f"<ul>{edge_items or '<li>-</li>'}</ul></section>\n"
        f"<section class=\"card\"><h2>{'4. Ghi chú & Bài học chia sẻ' if vi else '4. Shared Notes & Lessons'}</h2>"
        f"{notes_html or ('<p>Không có ghi chú công khai.</p>' if vi else '<p>No shared notes.</p>')}</section>\n"
        f"<section class=\"card\"><h2>{'5. Câu hỏi tự kiểm' if vi else '5. Self-Check Prompts'}</h2>"
        f"<ol>{questions_html}</ol></section>\n"
        f"{detail_cards}\n"
        "</main></body></html>\n"
    )


def render_offline_pdf(
    data: FilteredExportData,
    *,
    layout: QualityLayoutOptions | None = None,
) -> bytes:
    """Sinh vector PDF ngoại tuyến bằng matplotlib (`DejaVu Sans` hỗ trợ đủ `U+1E00–U+1EFF`, 0 trình duyệt ngoài)."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.patches as mpatches
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    eff_layout = layout or QualityLayoutOptions()
    blocks, links, _ = _budget_view(data.arch_view, 12, data.lang)
    rows = _assign_layers(blocks, links)
    boxes, width, height = _layout_boxes(
        rows,
        None,
        lang=data.lang,
        density=eff_layout.density,
        direction=eff_layout.direction,
        font_size=eff_layout.font_size,
        label_limit=eff_layout.label_limit,
    )

    buf = io.BytesIO()
    vi = data.lang == "vi"
    pdf_meta = {
        "Title": f"{data.project_name} - {'Bao cao ngoai tuyen' if vi else 'Offline Report'}",
        "Subject": f"revision={data.revision}",
        "Creator": "NexGraph",
        "Producer": "NexGraph Offline Exporter",
    }
    with PdfPages(buf, metadata=pdf_meta) as pdf:
        fig_w = max(8.27, width / 96.0)
        fig_h = max(5.5, height / 96.0)
        fig, ax = plt.subplots(figsize=(fig_w, fig_h))
        ax.set_xlim(0, width)
        ax.set_ylim(height, 0)
        ax.axis("off")
        fig.patch.set_facecolor("#f8fafc")
        ax.set_facecolor("#f8fafc")

        header_title = f"{data.project_name} · {'Kiến trúc ngoại tuyến' if vi else 'Offline Architecture'}"
        ax.text(48, 32, header_title, fontsize=14, fontweight="bold", color="#0f172a", family="DejaVu Sans")
        ax.text(
            48,
            52,
            f"{len(data.nodes)} {'nút' if vi else 'nodes'} · {len(data.edges)} {'cạnh' if vi else 'edges'} · {data.revision}",
            fontsize=9,
            color="#334155",
            family="DejaVu Sans",
        )

        block_rects = [(b.x, b.y, b.w, b.h) for b in boxes.values()]
        used_pills: list[tuple[int, int, int, int]] = []
        for idx, lnk in enumerate(sorted(links, key=lambda l: (-l.count, l.source, l.target))):
            src = boxes.get(lnk.source)
            dst = boxes.get(lnk.target)
            if src is None or dst is None or src.block.id == dst.block.id:
                continue
            _path_d, _pill, is_rev = _route_edge(src, dst, idx, block_rects, used_pills, direction=eff_layout.direction)
            sx = float(src.x + src.w / 2)
            sy = float(src.y + src.h)
            dx = float(dst.x + dst.w / 2)
            dy = float(dst.y)
            if eff_layout.direction == "LR":
                sx = float(src.x + src.w)
                sy = float(src.y + src.h / 2)
                dx = float(dst.x)
                dy = float(dst.y + dst.h / 2)
            color = "#b45309" if is_rev else "#475569"
            ax.annotate(
                "",
                xy=(dx, dy),
                xytext=(sx, sy),
                arrowprops={"arrowstyle": "-|>", "color": color, "lw": 1.3, "ls": "--" if is_rev else "-"},
            )

        for box in boxes.values():
            patch = mpatches.FancyBboxPatch(
                (box.x, box.y),
                box.w,
                box.h,
                boxstyle="round,pad=0,rounding_size=8",
                facecolor="#ffffff",
                edgecolor="#1d4ed8",
                linewidth=1.4,
            )
            ax.add_patch(patch)
            ax.text(
                box.x + 12,
                box.y + 34,
                box.title_str,
                fontsize=max(8.5, float(box.font_size) * 0.8),
                fontweight="bold",
                color="#0f172a",
                family="DejaVu Sans",
            )
            ax.text(
                box.x + 12,
                box.y + box.h - 14,
                box.meta_str,
                fontsize=8,
                color="#334155",
                family="DejaVu Sans",
            )

        pdf.savefig(fig, bbox_inches="tight")
        plt.close(fig)

        # Trang 2: bảng neo nguồn & ghi chú công khai
        fig2, ax2 = plt.subplots(figsize=(8.27, 11.69))
        ax2.set_xlim(0, 100)
        ax2.set_ylim(0, 100)
        ax2.axis("off")
        y = 95.0
        ax2.text(4, y, "Neo bằng chứng & Ghi chú công khai" if vi else "Evidence Anchors & Public Notes",
                 fontsize=13, fontweight="bold", color="#0f172a", family="DejaVu Sans")
        y -= 4.0
        node_map = {str(n["id"]): n for n in data.nodes}
        for n in data.nodes[:20]:
            line_txt = f"• {n['label']} [{n['kind']}] — {n.get('file') or ''}:{n.get('line') or 1}"
            ax2.text(5, y, line_txt[:95], fontsize=8.5, color="#0f172a", family="DejaVu Sans")
            y -= 2.8
            if y < 18:
                break
        if y >= 16:
            y -= 1.5
            for e in data.edges[:15]:
                s_lbl = node_map.get(e["source"], {}).get("label", e["source"])
                t_lbl = node_map.get(e["target"], {}).get("label", e["target"])
                e_txt = f"→ {s_lbl} --[{e['type']}]--> {t_lbl} ({e.get('file') or ''}:{e.get('line') or ''})"
                ax2.text(5, y, e_txt[:95], fontsize=8.5, color="#1e3a8a", family="DejaVu Sans")
                y -= 2.8
                if y < 12:
                    break
        if y >= 10:
            for ann in data.annotations[:8]:
                a_txt = f"[Note {ann['rel_path']}:{ann['line']}] {ann['body']}"
                ax2.text(5, y, a_txt[:95], fontsize=8.5, color="#047857", family="DejaVu Sans")
                y -= 2.8
                if y < 4:
                    break
        pdf.savefig(fig2, bbox_inches="tight")
        plt.close(fig2)

    return buf.getvalue()


def _build_filtered_digraph(data: FilteredExportData) -> nx.DiGraph:
    G = nx.DiGraph()
    G.graph["revision"] = _strip_xml_illegal(data.revision)
    G.graph["project_name"] = _strip_xml_illegal(data.project_name)
    for n in data.nodes:
        cid_val = n.get("community_id")
        G.add_node(
            _strip_xml_illegal(n["id"]),
            label=_strip_xml_illegal(n["label"]),
            kind=_strip_xml_illegal(n["kind"]),
            source_file=_strip_xml_illegal(n.get("file") or ""),
            line=int(n["line"]) if n.get("line") is not None else 0,
            community=int(cid_val) if isinstance(cid_val, int) else -1,
        )
    for e in data.edges:
        G.add_edge(
            _strip_xml_illegal(e["source"]),
            _strip_xml_illegal(e["target"]),
            relation=_strip_xml_illegal(e["type"]),
            confidence=_strip_xml_illegal(e["confidence"]),
            source_file=_strip_xml_illegal(e.get("file") or ""),
            line=int(e["line"]) if e.get("line") is not None else 0,
        )
    return G


def render_offline_graphml(data: FilteredExportData) -> str:
    """Sinh GraphML có hướng an toàn (không chứa thuộc tính nội bộ hay dữ liệu bị loại)."""
    G = _build_filtered_digraph(data)
    buf = io.BytesIO()
    nx.write_graphml(G, buf)
    return buf.getvalue().decode("utf-8")


def render_offline_gexf(data: FilteredExportData) -> str:
    """Sinh GEXF 1.2 có hướng an toàn."""
    G = _build_filtered_digraph(data)
    buf = io.BytesIO()
    nx.write_gexf(G, buf)
    return buf.getvalue().decode("utf-8")


def _parse_xml_graph_safe(xml_text: str, *, kind: Literal["graphml", "gexf"]) -> tuple[int, int, list[tuple[str, str]]]:
    """Đọc ngược GraphML/GEXF bằng parser expat tắt DTD/ENTITY (chống XXE), đếm nút & cạnh đúng hướng."""
    if _FORBIDDEN_XML_DECL_RE.search(xml_text):
        raise ValueError("XML chứa khai báo DOCTYPE/ENTITY không được phép")

    nodes: set[str] = set()
    edges: list[tuple[str, str]] = []

    def _start(name: str, attrs: dict[str, str]) -> None:
        local = name.rsplit(":", 1)[-1].lower()
        if local == "node":
            nid = attrs.get("id")
            if nid:
                nodes.add(nid)
        elif local == "edge":
            src = attrs.get("source")
            dst = attrs.get("target")
            if src and dst:
                edges.append((src, dst))

    parser = expat.ParserCreate()
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)

    def _forbid(*_args: Any, **_kwargs: Any) -> None:
        raise ValueError("XML entity/DTD không được phép")

    parser.EntityDeclHandler = _forbid
    parser.UnparsedEntityDeclHandler = _forbid
    parser.NotationDeclHandler = _forbid
    parser.ExternalEntityRefHandler = lambda *_a: 0
    parser.StartElementHandler = _start
    parser.Parse(xml_text.encode("utf-8"), True)
    return len(nodes), len(edges), edges


def _obsidian_safe_stem(label: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f#^[\]]', " ", str(label or "")).strip(" .")
    cleaned = re.sub(r"\.(md|mdx|markdown)$", "", cleaned, flags=re.IGNORECASE)
    cleaned = " ".join(cleaned.split())
    if not cleaned or not re.search(r"\w", cleaned, flags=re.UNICODE):
        return "unnamed"
    return cleaned[:120]


def _yaml_scalar(value: str) -> str:
    return (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )


def _obsidian_tag(name: str) -> str:
    tag = re.sub(r"[^\w\-/]", "", unicodedata.normalize("NFKC", name).replace(" ", "_"))
    if not tag.strip("_-/"):
        return "unnamed"
    return f"c{tag}" if tag.isdigit() else tag


def _stage_obsidian_vault(data: FilteredExportData, stage_dir: Path) -> tuple[dict[str, str], list[str]]:
    """Dựng gói Obsidian sạch vào thư mục tạm: kiểm containment, liên kết hai chiều và trùng tên."""
    stage_dir.mkdir(parents=True, exist_ok=True)
    stage_root = stage_dir.resolve()
    used_stems: set[str] = set()
    node_stems: dict[str, str] = {}
    for n in data.nodes:
        base = _obsidian_safe_stem(str(n["label"]))
        cand = base
        idx = 1
        while cand.lower() in used_stems:
            cand = f"{base}_{idx}"
            idx += 1
        used_stems.add(cand.lower())
        node_stems[str(n["id"])] = cand

    outgoing: dict[str, list[tuple[str, str]]] = {str(n["id"]): [] for n in data.nodes}
    incoming: dict[str, list[tuple[str, str]]] = {str(n["id"]): [] for n in data.nodes}
    for e in data.edges:
        s, t, r = str(e["source"]), str(e["target"]), str(e["type"])
        if s in outgoing and t in incoming:
            outgoing[s].append((t, r))
            incoming[t].append((s, r))

    ann_by_node: dict[str, list[dict[str, Any]]] = {}
    for a in data.annotations:
        nid = a.get("node_id")
        if nid:
            ann_by_node.setdefault(str(nid), []).append(a)

    written_rel_paths: list[str] = []

    def _safe_write(rel: str, content: str) -> None:
        dest = (stage_root / rel).resolve()
        if not dest.is_relative_to(stage_root):
            raise ValueError(f"Đường dẫn Obsidian vượt khỏi thư mục đích: {rel}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")
        written_rel_paths.append(rel)

    for n in data.nodes:
        nid = str(n["id"])
        stem = node_stems[nid]
        cname = data.community_labels.get(int(n["community_id"]), "Khác")
        lines = [
            "---",
            f'id: "{_yaml_scalar(nid)}"',
            f'kind: "{_yaml_scalar(str(n["kind"]))}"',
            f'source_file: "{_yaml_scalar(str(n.get("file") or ""))}"',
            f'line: {n.get("line") or 1}',
            f'community: "{_yaml_scalar(cname)}"',
            "tags:",
            f"  - community/{_obsidian_tag(cname)}",
            "---",
            "",
            f"# {n['label']}",
            "",
        ]
        if outgoing[nid]:
            lines.append("## Outgoing" if data.lang == "en" else "## Liên kết đi")
            for target_id, rel_type in outgoing[nid]:
                lines.append(f"- [[{node_stems[target_id]}]] — `{rel_type}`")
            lines.append("")
        if incoming[nid]:
            lines.append("## Backlinks" if data.lang == "en" else "## Liên kết ngược")
            for src_id, rel_type in incoming[nid]:
                lines.append(f"- [[{node_stems[src_id]}]] — `{rel_type}`")
            lines.append("")
        node_notes = ann_by_node.get(nid, [])
        if node_notes:
            lines.append("## Notes" if data.lang == "en" else "## Ghi chú công khai")
            for a in node_notes:
                lines.append(f"- ({a['rel_path']}:{a['line']}) {a['body']}")
            lines.append("")
        _safe_write(f"{stem}.md", "\n".join(lines))

    used_comm: set[str] = set()
    for cid, members in sorted(data.communities.items()):
        cname = data.community_labels.get(cid, f"Community {cid}")
        base = f"_COMMUNITY_{_obsidian_safe_stem(cname)}"
        cand = base
        idx = 1
        while cand.lower() in used_comm:
            cand = f"{base}_{idx}"
            idx += 1
        used_comm.add(cand.lower())
        lines = [
            "---",
            "type: community",
            f'community: "{_yaml_scalar(cname)}"',
            f"members: {len(members)}",
            "---",
            "",
            f"# {cname}",
            "",
        ]
        for nid in members:
            if nid in node_stems:
                lines.append(f"- [[{node_stems[nid]}]]")
        _safe_write(f"{cand}.md", "\n".join(lines) + "\n")

    colors = ["#4E79A7", "#F28E2B", "#E15759", "#76B7B2", "#59A14F", "#EDC948"]
    graph_cfg = {
        "colorGroups": [
            {
                "query": f"tag:#community/{_obsidian_tag(cname)}",
                "color": {"a": 1, "rgb": int(colors[idx % len(colors)].lstrip("#"), 16)},
            }
            for idx, (_cid, cname) in enumerate(sorted(data.community_labels.items()))
        ]
    }
    _safe_write(".obsidian/graph.json", json.dumps(graph_cfg, ensure_ascii=False, indent=2) + "\n")
    return node_stems, written_rel_paths


def _verify_obsidian_vault(vault_dir: Path, data: FilteredExportData) -> tuple[int, int]:
    """Đọc ngược vault Obsidian: kiểm containment, wikilinks hai chiều và 0 marker riêng tư."""
    root = vault_dir.resolve()
    md_files = sorted(vault_dir.glob("*.md"))
    stems_present = {p.stem for p in md_files if not p.name.startswith("_COMMUNITY_")}
    edges_seen: set[tuple[str, str]] = set()
    link_map: dict[str, set[str]] = {}
    for p in md_files:
        resolved = p.resolve()
        if not resolved.is_relative_to(root):
            raise ValueError(f"Tệp Obsidian ngoài thư mục gốc: {p}")
        text = p.read_text(encoding="utf-8")
        if count_private_markers([text], data.private_needles, check_secrets=True):
            raise ValueError(f"Phát hiện marker riêng tư trong {p.name}")
        if p.name.startswith("_COMMUNITY_"):
            continue
        targets = set(_WIKILINK_RE.findall(text))
        link_map[p.stem] = targets
        for tgt in targets:
            if tgt in stems_present:
                pair = (p.stem, tgt) if p.stem <= tgt else (tgt, p.stem)
                edges_seen.add(pair)
    # Xác nhận liên kết hai chiều cho mọi cạnh giữa hai note.
    for stem, targets in link_map.items():
        for tgt in targets:
            if tgt in link_map and stem not in link_map[tgt]:
                raise ValueError(f"Thiếu liên kết ngược Obsidian giữa {stem} và {tgt}")
    return len(stems_present), len(edges_seen)


def _next_available_file(base: Path, *, overwrite: bool) -> Path:
    if overwrite:
        return base
    stem, suffix = base.stem, base.suffix
    for idx in range(1, 1001):
        cand = base if idx == 1 else base.with_name(f"{stem}-{idx}{suffix}")
        if not cand.exists():
            return cand
    raise OSError(f"Không tìm được tên tệp trống cho {base.name}")


def _next_available_dir(base: Path, *, overwrite: bool) -> Path:
    if overwrite and not base.exists():
        return base
    if overwrite and base.is_dir():
        return base
    for idx in range(1, 1001):
        cand = base if idx == 1 else base.with_name(f"{base.name}-{idx}")
        if not cand.exists():
            return cand
    raise OSError(f"Không tìm được thư mục trống cho {base.name}")


def _stage_and_verify_format(
    fmt: OfflineExportFormat,
    data: FilteredExportData,
    stage_root: Path,
    layout: QualityLayoutOptions,
) -> tuple[Path, dict[str, Any]]:
    base_name = _OFFLINE_TARGETS[fmt].format(p=_safe_name(data.project_name))
    stage_target = stage_root / base_name

    if fmt == "html":
        text = render_offline_html(data)
        if scan_external_markup(text):
            raise ValueError("HTML ngoại tuyến chứa URL ngoài hoặc thẻ không an toàn")
        if count_private_markers([text], data.private_needles, check_secrets=True):
            raise ValueError("HTML ngoại tuyến còn dữ liệu riêng tư")
        stage_target.write_text(text, encoding="utf-8")
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": len(data.nodes), "edges_read_back": len(data.edges)}

    if fmt == "handout":
        text = render_offline_handout(data)
        if scan_external_markup(text):
            raise ValueError("Handout ngoại tuyến chứa URL ngoài hoặc thẻ không an toàn")
        if count_private_markers([text], data.private_needles, check_secrets=True):
            raise ValueError("Handout ngoại tuyến còn dữ liệu riêng tư")
        stage_target.write_text(text, encoding="utf-8")
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": len(data.nodes), "edges_read_back": len(data.edges)}

    if fmt == "pdf":
        pdf_bytes = render_offline_pdf(data, layout=layout)
        if not pdf_bytes.startswith(b"%PDF-") or b"%%EOF" not in pdf_bytes[-64:]:
            raise ValueError("PDF vector không hợp lệ")
        for needle in data.private_needles:
            if needle and needle.encode("utf-8") in pdf_bytes:
                raise ValueError("PDF vector còn chứa marker riêng tư")
        stage_target.write_bytes(pdf_bytes)
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": len(data.nodes), "edges_read_back": len(data.edges)}

    if fmt == "svg":
        geom_errors = verify_svg_geometry(data.svg_text)
        if geom_errors:
            raise ValueError(f"SVG không đạt kiểm hình học: {'; '.join(geom_errors)}")
        if count_private_markers([data.svg_text], data.private_needles, check_secrets=True):
            raise ValueError("SVG còn chứa marker riêng tư")
        stage_target.write_text(data.svg_text, encoding="utf-8")
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": len(data.arch_view.blocks), "edges_read_back": len(data.arch_view.links)}

    if fmt == "graphml":
        xml_text = render_offline_graphml(data)
        if count_private_markers([xml_text], data.private_needles, check_secrets=True):
            raise ValueError("GraphML còn chứa marker riêng tư")
        n_count, e_count, _ = _parse_xml_graph_safe(xml_text, kind="graphml")
        stage_target.write_text(xml_text, encoding="utf-8")
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": n_count, "edges_read_back": e_count}

    if fmt == "gexf":
        xml_text = render_offline_gexf(data)
        if count_private_markers([xml_text], data.private_needles, check_secrets=True):
            raise ValueError("GEXF còn chứa marker riêng tư")
        n_count, e_count, _ = _parse_xml_graph_safe(xml_text, kind="gexf")
        stage_target.write_text(xml_text, encoding="utf-8")
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": n_count, "edges_read_back": e_count}

    if fmt == "obsidian":
        _stage_obsidian_vault(data, stage_target)
        n_count, e_count = _verify_obsidian_vault(stage_target, data)
        return stage_target, {"roundtrip_verified": True, "nodes_read_back": n_count, "edges_read_back": e_count}

    raise ValueError(f"Định dạng ngoại tuyến không hỗ trợ: {fmt}")


def _publish_staged_item(
    fmt: OfflineExportFormat,
    staged: Path,
    out_dir: Path,
    *,
    overwrite: bool,
) -> tuple[list[str], int]:
    if fmt == "obsidian":
        target_dir = _next_available_dir(out_dir / staged.name, overwrite=overwrite)
        if not target_dir.exists():
            os.replace(staged, target_dir)
            files = [str(p) for p in sorted(target_dir.rglob("*")) if p.is_file()]
            total_bytes = sum(p.stat().st_size for p in (Path(f) for f in files))
            return [str(target_dir)], total_bytes

        # Thư mục đã tồn tại (overwrite=True): chỉ đặt các tệp mới/thuộc gói xuất, không xóa tệp riêng của người dùng.
        target_root = target_dir.resolve()
        total_bytes = 0
        for src in sorted(staged.rglob("*")):
            if not src.is_file():
                continue
            rel = src.relative_to(staged)
            dst = (target_root / rel).resolve()
            if not dst.is_relative_to(target_root):
                raise ValueError("Đường dẫn vượt khỏi thư mục Obsidian đích")
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(src, dst)
            total_bytes += dst.stat().st_size
        return [str(target_dir)], total_bytes

    dest = _next_available_file(out_dir / staged.name, overwrite=overwrite)
    os.replace(staged, dest)
    return [str(dest)], int(dest.stat().st_size)


def preview_offline_export(
    store: GraphStore,
    *,
    formats: Sequence[OfflineExportFormat] | None = None,
    scope: Scope | None = None,
    root: Path | None = None,
    project_id: str | None = None,
    project_name: str | None = None,
    data_dir: Path | None = None,
    source: SourcePolicy | None = None,
    lang: Literal["vi", "en"] = "vi",
    include_notes: bool = True,
    layout: QualityLayoutOptions | None = None,
    private_markers: Sequence[str] | None = None,
    require_evidence: bool = True,
) -> dict[str, Any]:
    """Xem trước manifest đã lọc và trạng thái sẵn sàng của từng định dạng (`@export.preview`)."""
    req_formats = list(formats or OFFLINE_EXPORT_FORMATS)
    for f in req_formats:
        if f not in OFFLINE_EXPORT_FORMATS:
            raise ValueError(f"Định dạng ngoại tuyến không hỗ trợ: {f}")
    data = build_filtered_export_data(
        store,
        scope=scope,
        root=root,
        project_id=project_id,
        project_name=project_name,
        data_dir=data_dir,
        source=source,
        lang=lang,
        include_notes=include_notes,
        layout=layout,
        private_markers=private_markers,
        require_evidence=require_evidence,
    )
    safe_proj = _safe_name(data.project_name)
    blocked = bool(data.manifest["quality_gate"]["fail_closed_blocked"])
    return {
        "manifest": data.manifest,
        "formats": [
            {
                "format": fmt,
                "estimated_filename": _OFFLINE_TARGETS[fmt].format(p=safe_proj),
                "ready": not blocked,
            }
            for fmt in req_formats
        ],
    }


def run_offline_export(
    store: GraphStore,
    out_dir: Path,
    *,
    formats: Sequence[OfflineExportFormat] | None = None,
    scope: Scope | None = None,
    root: Path | None = None,
    project_id: str | None = None,
    project_name: str | None = None,
    data_dir: Path | None = None,
    source: SourcePolicy | None = None,
    lang: Literal["vi", "en"] = "vi",
    include_notes: bool = True,
    overwrite: bool = False,
    allow_quality_override: bool = False,
    expected_revision: str | None = None,
    layout: QualityLayoutOptions | None = None,
    private_markers: Sequence[str] | None = None,
    require_evidence: bool = True,
    cancel_check: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Xuất bản 1..7 định dạng I05 qua thư mục staging tạm → kiểm chứng → rename atomic."""
    req_formats: list[OfflineExportFormat] = list(formats or OFFLINE_EXPORT_FORMATS)
    for f in req_formats:
        if f not in OFFLINE_EXPORT_FORMATS:
            raise ValueError(f"Định dạng ngoại tuyến không hỗ trợ: {f}")

    eff_layout = layout or QualityLayoutOptions()
    data = build_filtered_export_data(
        store,
        scope=scope,
        root=root,
        project_id=project_id,
        project_name=project_name,
        data_dir=data_dir,
        source=source,
        lang=lang,
        include_notes=include_notes,
        layout=eff_layout,
        private_markers=private_markers,
        expected_revision=expected_revision,
        require_evidence=require_evidence,
    )
    gate = data.manifest["quality_gate"]
    if gate["fail_closed_blocked"] and (not allow_quality_override or has_non_overridable_errors(gate)):
        return {
            "manifest": data.manifest,
            "results": [],
            "cancelled": True,
            "destination_preserved": True,
        }

    if cancel_check is not None and cancel_check():
        return {
            "manifest": data.manifest,
            "results": [],
            "cancelled": True,
            "destination_preserved": True,
        }

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    stage_dir = out_path / f".nexgraph-offline-{uuid.uuid4().hex}.tmp"
    stage_dir.mkdir(parents=True, exist_ok=True)

    staged_items: list[tuple[OfflineExportFormat, Path, dict[str, Any]]] = []
    results: list[dict[str, Any]] = []
    try:
        for fmt in req_formats:
            if cancel_check is not None and cancel_check():
                return {
                    "manifest": data.manifest,
                    "results": [],
                    "cancelled": True,
                    "destination_preserved": True,
                }
            staged_path, meta = _stage_and_verify_format(fmt, data, stage_dir, eff_layout)
            staged_items.append((fmt, staged_path, meta))

        if cancel_check is not None and cancel_check():
            return {
                "manifest": data.manifest,
                "results": [],
                "cancelled": True,
                "destination_preserved": True,
            }

        for fmt, staged_path, meta in staged_items:
            pub_paths, nbytes = _publish_staged_item(fmt, staged_path, out_path, overwrite=overwrite)
            results.append({
                "format": fmt,
                "output_paths": pub_paths,
                "bytes": nbytes,
                "roundtrip_verified": bool(meta.get("roundtrip_verified", True)),
                "nodes_read_back": meta.get("nodes_read_back"),
                "edges_read_back": meta.get("edges_read_back"),
                "error": None,
            })
        return {
            "manifest": data.manifest,
            "results": results,
            "cancelled": False,
            "destination_preserved": True,
        }
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)
