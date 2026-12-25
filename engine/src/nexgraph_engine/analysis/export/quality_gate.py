"""Cổng kiểm tra chất lượng sơ đồ 4 nhóm & fail-closed (`G032 I04`).

Kiểm tra 4 nhóm: `content`, `geometry`, `readability`, `source`:
- Phát hiện tràn/cắt nhãn tiếng Việt (`U+1E00–U+1EFF` wide glyphs) ở kích thước đích.
- Phát hiện hai hộp nhãn chồng đè nhau (bounding box overlap).
- Phát hiện đường dẫn/nút thiếu neo bằng chứng nguồn (`file:line` / `node_id`).
- Phát hiện ghi chú riêng tư (`shared=0`), `PRIVATE_SECRET_MARKER`, secret hoặc nguồn bị thu hồi `SourcePolicy`
  còn sót trong nội dung hiển thị hoặc metadata nhúng.
- Chặn xuất tự động (`fail_closed_blocked = True`) khi còn lỗi nghiêm trọng, kèm vị trí cụ thể để UI nhảy tới sửa.
"""
from __future__ import annotations

import hashlib
import re
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from html import unescape as html_unescape
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link, UnknownBlock, build_view
from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.export.svg_deterministic import (
    DEFAULT_MAX_BLOCKS,
    SVG_NS,
    _truncate,
    has_vietnamese_extended,
    inspect_svg_geometry,
    measure_text_height_px,
    measure_text_width_px,
    render_deterministic_svg,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

PRIVATE_SECRET_MARKER = "PRIVATE_SECRET_MARKER"

_EXTERNAL_MARKUP_RE = re.compile(
    r"https?://|@import\b|url\(\s*['\"]?https?://|(?:javascript|vbscript)\s*:|data\s*:\s*text/html"
    r"|<\s*/?\s*(?:script|iframe|object|embed)\b"
    r"|<\s*template\b[^>]*\bshadowroot(?:mode)?\b"
    r"|\bon[a-z0-9_-]+\s*=",
    re.IGNORECASE,
)
_SAFE_XMLNS_URL_RE = re.compile(
    r"^https?://(?:www\.w3\.org/\d{4}/(?:svg|xhtml|xlink|XMLSchema(?:-instance)?)|graphml\.graphdrawing\.org/xmlns|gexf\.net/[\d.]+|purl\.org/)",
    re.IGNORECASE,
)
_XMLNS_SCAN_RE = re.compile(r'xmlns(?::[A-Za-z0-9_-]+)?\s*=\s*["\'][^"\']+["\']', re.IGNORECASE)

NON_OVERRIDABLE_CODES: frozenset[str] = frozenset({
    "REVOKED_SOURCE_LEAK",
    "PRIVATE_DATA_LEAK",
    "EXTERNAL_URL_OR_UNSAFE_MARKUP",
    "UNFILTERED_CONTENT_LEAK",
    "EMPTY_DIAGRAM_CONTENT",
    "REVISION_MISMATCH",
})


@dataclass(frozen=True)
class QualityLayoutOptions:
    density: Literal["compact", "normal", "spacious"] = "normal"
    direction: Literal["TD", "LR"] = "TD"
    font_size: int = 13
    label_limit: int = 36
    target_width: int | None = None
    target_height: int | None = None
    measure_geometry: bool = True


def compute_locked_revision(
    store: GraphStore,
    *,
    scope: Scope | None = None,
    source: SourcePolicy | None = None,
) -> str:
    """Tính khóa revision tất định theo lần lập chỉ mục + phạm vi + chính sách nguồn."""
    run = store.last_completed_run()
    run_id = int(run[0]) if run else 0
    commit_sha = str(run[1] or "") if run else ""
    h = hashlib.sha256()
    scope_desc = f"{scope.kind}:{scope.value or ''}:{scope.limit}" if scope else "all::"
    h.update(f"{run_id}:{commit_sha}:{scope_desc}\n".encode())
    for rel, sha in store.conn.execute(
        "SELECT duong_dan_tuong_doi, ma_bam FROM tep ORDER BY duong_dan_tuong_doi"
    ):
        allowed = True if source is None or rel == EXTERNAL_FILE else source.allows(str(rel))
        h.update(f"{rel}:{sha}:{int(allowed)}\n".encode())
    return f"rev:{run_id}:{h.hexdigest()[:16]}"


def _strip_safe_xmlns(text: str) -> str:
    cleaned = text.replace(f'xmlns="{SVG_NS}"', "")

    def _repl(match: re.Match[str]) -> str:
        raw = match.group(0)
        url_m = re.search(r"https?://[^\s\"']+", raw, re.IGNORECASE)
        if url_m and _SAFE_XMLNS_URL_RE.match(url_m.group(0)):
            return ""
        return raw

    return _XMLNS_SCAN_RE.sub(_repl, cleaned)


def scan_external_markup(text: str) -> list[str]:
    """Phát hiện URL ngoài, `@import`, `<template shadowrootmode>`, `<script>`, `on*=` cả trên chuỗi gốc lẫn giải mã entity."""
    if not text:
        return []
    raw_stripped = _strip_safe_xmlns(text)
    once = _strip_safe_xmlns(html_unescape(text))
    twice = _strip_safe_xmlns(html_unescape(once))
    candidates = [raw_stripped]
    if once != raw_stripped:
        candidates.append(once)
    if twice != once:
        candidates.append(twice)
    hits: list[str] = []
    seen: set[str] = set()
    for sample in candidates:
        for m in _EXTERNAL_MARKUP_RE.finditer(sample):
            tok = m.group(0)
            if tok not in seen:
                seen.add(tok)
                hits.append(tok)
    return hits


def collect_private_needles(
    *,
    data_dir: Path | None = None,
    project_id: str | None = None,
    private_markers: Sequence[str] | None = None,
) -> list[str]:
    """Thu thập chuỗi đánh dấu riêng tư (chỉ dùng nội bộ bộ lọc để kiểm chống rò rỉ, không trả ra ngoài)."""
    needles: list[str] = [PRIVATE_SECRET_MARKER]
    for m in private_markers or ():
        s = str(m).strip()
        if s and s not in needles:
            needles.append(s)
    if data_dir is not None and project_id:
        app_db_path = Path(data_dir) / "app.db"
        if app_db_path.is_file():
            with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
                for item in AppPrefsStore(app_conn).list_annotations(project_id, shared_only=False):
                    if not item.get("shared", False):
                        body = str(item.get("body") or "").strip()
                        if len(body) >= 6 and body not in needles:
                            needles.append(body)
    return needles


def count_private_markers(
    texts: Sequence[str],
    needles: Sequence[str],
    *,
    check_secrets: bool = True,
) -> list[tuple[int, str]]:
    """Đếm vị trí văn bản còn chứa marker riêng tư hoặc secret chưa che."""
    hits: list[tuple[int, str]] = []
    for idx, raw in enumerate(texts):
        if not raw:
            continue
        matched = False
        for needle in needles:
            if needle and needle in raw:
                hits.append((idx, "private_marker"))
                matched = True
                break
        if not matched and check_secrets and redact_doc_secrets(raw) != raw:
            hits.append((idx, "unredacted_secret"))
    return hits


def _boxes_overlap_rect(a: dict[str, float], b: dict[str, float]) -> dict[str, int] | None:
    ax1, ay1, aw, ah = float(a["x"]), float(a["y"]), float(a["width"]), float(a["height"])
    bx1, by1, bw, bh = float(b["x"]), float(b["y"]), float(b["width"]), float(b["height"])
    ix1 = max(ax1, bx1)
    iy1 = max(ay1, by1)
    ix2 = min(ax1 + aw, bx1 + bw)
    iy2 = min(ay1 + ah, by1 + bh)
    if ix2 <= ix1 or iy2 <= iy1:
        return None
    return {
        "x": int(round(ix1)),
        "y": int(round(iy1)),
        "width": max(1, int(round(ix2 - ix1))),
        "height": max(1, int(round(iy2 - iy1))),
    }


def _issue(
    issues: list[dict[str, Any]],
    *,
    group: Literal["content", "geometry", "readability", "source"],
    severity: Literal["error", "warning", "info"],
    code: str,
    message: str,
    node_id: str | None = None,
    label: str | None = None,
    file: str | None = None,
    line: int | None = None,
    bounds: dict[str, int] | None = None,
    fix_hint: str | None = None,
) -> None:
    issues.append({
        "id": f"q_{len(issues) + 1:03d}_{code.lower()}",
        "group": group,
        "severity": severity,
        "code": code,
        "message": message,
        "node_id": node_id,
        "label": label,
        "file": file,
        "line": line,
        "bounds": bounds,
        "fix_hint": fix_hint,
    })


def _check_explicit_boxes(
    boxes: Sequence[dict[str, Any]],
    issues: list[dict[str, Any]],
    *,
    default_font_size: int,
    label_limit: int,
    target_width: int | None,
    target_height: int | None,
) -> tuple[int, int]:
    overlapping = 0
    clipped = 0
    norm_boxes: list[dict[str, Any]] = []
    max_x = 0.0
    max_y = 0.0

    for idx, raw in enumerate(boxes):
        x = float(raw.get("x", 0))
        y = float(raw.get("y", 0))
        w = float(raw.get("width", raw.get("w", 0)))
        h = float(raw.get("height", raw.get("h", 0)))
        nid = str(raw.get("node_id") or f"box_{idx}")
        disp_label = str(raw.get("label") or "")
        raw_label = str(raw.get("raw_label") or disp_label)
        fsize = float(raw.get("font_size") or default_font_size)
        bold = bool(raw.get("bold", True))
        pad_x = float(raw.get("padding_x", 16))
        pad_y = float(raw.get("padding_y", 8))
        file_ref = str(raw["file"]) if raw.get("file") else None
        line_ref = int(raw["line"]) if isinstance(raw.get("line"), int) else None

        bounds = {"x": int(round(x)), "y": int(round(y)), "width": int(round(w)), "height": int(round(h))}
        norm_boxes.append({"node_id": nid, "label": disp_label, "file": file_ref, "line": line_ref, "x": x, "y": y, "width": w, "height": h})
        max_x = max(max_x, x + w)
        max_y = max(max_y, y + h)

        est_w = measure_text_width_px(raw_label, fsize, bold=bold)
        est_h = measure_text_height_px(raw_label, fsize)
        avail_w = max(0.0, w - pad_x)
        avail_h = max(0.0, h - pad_y)
        truncated_by_limit = len(" ".join(raw_label.split())) > label_limit or (disp_label != raw_label)
        if est_w > avail_w or est_h > avail_h or truncated_by_limit:
            clipped += 1
            is_vi = has_vietnamese_extended(raw_label)
            code = "VIETNAMESE_LABEL_OVERFLOW" if is_vi else "LABEL_CLIPPED"
            msg = (
                f"Nhãn tiếng Việt '{disp_label}' tràn hoặc bị cắt trong hộp ({est_w:.0f}px > {avail_w:.0f}px)"
                if is_vi
                else f"Nhãn '{disp_label}' vượt kích thước hộp hoặc bị cắt theo giới hạn nhãn"
            )
            _issue(
                issues,
                group="readability",
                severity="error",
                code=code,
                message=msg,
                node_id=nid,
                label=disp_label,
                file=file_ref,
                line=line_ref,
                bounds=bounds,
                fix_hint="Tăng giới hạn nhãn, mở rộng hộp thẻ hoặc chuyển hướng/mật độ rộng hơn.",
            )

    for i in range(len(norm_boxes)):
        for j in range(i + 1, len(norm_boxes)):
            inter = _boxes_overlap_rect(norm_boxes[i], norm_boxes[j])
            if inter is not None:
                overlapping += 1
                _issue(
                    issues,
                    group="geometry",
                    severity="error",
                    code="LABEL_BOX_OVERLAP",
                    message=f"Hộp nhãn '{norm_boxes[i]['label']}' chồng đè lên '{norm_boxes[j]['label']}'.",
                    node_id=norm_boxes[i]["node_id"],
                    label=norm_boxes[i]["label"],
                    file=norm_boxes[i]["file"],
                    line=norm_boxes[i]["line"],
                    bounds=inter,
                    fix_hint="Tăng khoảng cách mật độ hoặc đổi hướng bố cục để tách hai hộp.",
                )

    if (target_width is not None and max_x > target_width) or (target_height is not None and max_y > target_height):
        _issue(
            issues,
            group="geometry",
            severity="warning",
            code="VIEWPORT_EXCEEDED",
            message=f"Kích thước sơ đồ ({int(max_x)}x{int(max_y)}) vượt khung đích ({target_width or '-'}x{target_height or '-'}).",
            bounds={"x": 0, "y": 0, "width": int(max_x), "height": int(max_y)},
            fix_hint="Chọn mật độ gọn hơn hoặc giảm cỡ chữ để vừa khung đích.",
        )
    return overlapping, clipped


def _check_svg_geometry_issues(
    svg_text: str,
    issues: list[dict[str, Any]],
    *,
    target_width: int | None,
    target_height: int | None,
) -> tuple[int, int]:
    report = inspect_svg_geometry(svg_text)
    overlapping = len(report["overlapping_pairs"])
    clipped = len(report["clipped_labels"])

    for pair in report["overlapping_pairs"]:
        _issue(
            issues,
            group="geometry",
            severity="error",
            code="LABEL_BOX_OVERLAP",
            message=f"Hai hộp SVG chồng đè: {pair['a']} và {pair['b']}.",
            node_id=str(pair["a"]),
            bounds=pair["bounds"],
            fix_hint="Tăng khoảng cách mật độ hoặc tái tạo sơ đồ tất định trên lưới 4px.",
        )
    for clip in report["clipped_labels"]:
        is_vi = bool(clip.get("vietnamese_extended"))
        _issue(
            issues,
            group="readability",
            severity="error",
            code="VIETNAMESE_LABEL_OVERFLOW" if is_vi else "LABEL_CLIPPED",
            message=f"Nhãn '{clip['label']}' tràn khỏi hộp SVG ({clip['estimated_width']:.0f}px > {clip['available_width']:.0f}px).",
            node_id=str(clip["node_id"]),
            label=str(clip["label"]),
            bounds=clip["bounds"],
            fix_hint="Mở rộng chiều rộng hộp hoặc tăng giới hạn nhãn.",
        )
    if report["external_urls"]:
        _issue(
            issues,
            group="source",
            severity="error",
            code="EXTERNAL_URL_OR_UNSAFE_MARKUP",
            message="SVG chứa URL ngoài, @import hoặc thẻ/thuộc tính thực thi không được phép.",
            fix_hint="Loại bỏ mọi CDN, @import và script ngoài khỏi SVG.",
        )
    for err in report["errors"]:
        err_s = str(err)
        if report["overlapping_pairs"] and ("overlap" in err_s.lower()):
            continue
        if report["clipped_labels"] and ("overflows block" in err_s.lower()):
            continue
        if report["external_urls"] and ("contains external url" in err_s.lower()):
            continue
        _issue(
            issues,
            group="geometry",
            severity="error",
            code="SVG_GEOMETRY_INVALID",
            message=err_s,
            fix_hint="Kiểm tra kích thước width/height, lưới 4px, thuộc tính a11y và tính hợp lệ XML của SVG.",
        )

    svg_w, svg_h = int(report["width"]), int(report["height"])
    if (target_width is not None and svg_w > target_width) or (target_height is not None and svg_h > target_height):
        _issue(
            issues,
            group="geometry",
            severity="warning",
            code="VIEWPORT_EXCEEDED",
            message=f"SVG ({svg_w}x{svg_h}) vượt kích thước đích ({target_width or '-'}x{target_height or '-'}).",
            bounds={"x": 0, "y": 0, "width": svg_w, "height": svg_h},
            fix_hint="Đổi mật độ compact hoặc giảm cỡ chữ.",
        )
    return overlapping, clipped


def _scope_node_pks(store: GraphStore, scope: Scope) -> list[int]:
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


def _collect_store_candidates(
    store: GraphStore,
    scope: Scope,
    source: SourcePolicy | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int, int]:
    pks = _scope_node_pks(store, scope)
    keep_set = set(pks)
    allowed_pks: set[int] = set()
    nodes: list[dict[str, Any]] = []
    hidden_nodes = 0

    for row in store.conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep ORDER BY n.ma_nut ASC"
    ):
        pk = int(row["ma_nut"])
        if pk not in keep_set:
            continue
        rel = row["file"]
        allowed = True
        if source is not None and rel and rel != EXTERNAL_FILE:
            allowed = source.allows(str(rel))
        if not allowed:
            hidden_nodes += 1
            continue
        allowed_pks.add(pk)
        nodes.append({
            "id": str(row["id_nut"]),
            "label": str(row["nhan"]),
            "kind": str(row["loai_nut"]),
            "file": None if rel == EXTERNAL_FILE else rel,
            "line": int(row["dong_bat_dau"]) if row["dong_bat_dau"] is not None else None,
            "in_graph": True,
        })

    edges: list[dict[str, Any]] = []
    simplified_edges = 0
    for row in store.conn.execute(
        "SELECT c.ma_canh, c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.muc_tin_cay, c.dong_bang_chung,"
        " ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file"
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
        ev_line = int(row["dong_bang_chung"]) if row["dong_bang_chung"] is not None else None
        etype = str(row["loai_canh"])
        conf = str(row["muc_tin_cay"])
        has_ev = bool(ev_file and ev_file != EXTERNAL_FILE and (
            ev_line is not None or (etype in ("DEFINES", "CONTAINS") and conf == "EXTRACTED")
        ))
        edges.append({
            "id": f"e_{row['ma_canh']}",
            "source": str(row["src_id"]),
            "target": str(row["dst_id"]),
            "type": etype,
            "confidence": conf,
            "file": None if ev_file == EXTERNAL_FILE else ev_file,
            "line": ev_line,
            "has_evidence": has_ev,
        })

    return nodes, edges, hidden_nodes, simplified_edges


def _build_arch_view_for_nodes(
    store: GraphStore,
    nodes: Sequence[dict[str, Any]],
    edges: Sequence[dict[str, Any]],
    scope: Scope,
    source: SourcePolicy | None,
    commit_sha: str | None,
) -> ArchView:
    if len(nodes) <= DEFAULT_MAX_BLOCKS:
        blocks = [
            Block(
                id=str(n["id"]),
                label=str(n.get("label") or n["id"]),
                kind=str(n.get("kind") or "function"),
                size=1,
                symbols=1,
                drillable=False,
            )
            for n in nodes
        ]
        node_ids = {b.id for b in blocks}
        link_counts: dict[tuple[str, str], dict[str, int]] = {}
        for e in edges:
            src, dst = str(e.get("source") or ""), str(e.get("target") or "")
            if src in node_ids and dst in node_ids and src != dst:
                bucket = link_counts.setdefault((src, dst), {})
                etype = str(e.get("type") or "CALLS")
                bucket[etype] = bucket.get(etype, 0) + 1
        links = [
            Link(s, t, sum(ts.values()), dict(sorted(ts.items())))
            for (s, t), ts in sorted(link_counts.items())
        ]
        return ArchView(parent=None, blocks=blocks, links=links, commit_sha=commit_sha)

    parent = scope.value if scope.kind == "community" else None
    keep_file = source.allows if source is not None else None
    try:
        return build_view(store.conn, parent, commit_sha=commit_sha, keep_file=keep_file)
    except UnknownBlock:
        return ArchView(parent=None, blocks=[], links=[], commit_sha=commit_sha)


def _check_source_and_evidence(
    store: GraphStore,
    nodes: Sequence[dict[str, Any]],
    edges: Sequence[dict[str, Any]],
    source: SourcePolicy | None,
    require_evidence: bool,
    issues: list[dict[str, Any]],
) -> tuple[float, int]:
    matched = 0
    total = len(nodes) + len(edges)
    revoked_count = 0

    for n in nodes:
        nid = str(n.get("id") or "")
        lbl = str(n.get("label") or nid)
        rel = n.get("file")
        line = n.get("line")
        if source is not None and isinstance(rel, str) and rel and not source.allows(rel):
            revoked_count += 1
            _issue(
                issues,
                group="source",
                severity="error",
                code="REVOKED_SOURCE_LEAK",
                message=f"Nút '{lbl}' thuộc nguồn đã bị thu hồi theo SourcePolicy ({rel}).",
                node_id=nid,
                label=lbl,
                file=rel,
                line=line if isinstance(line, int) else None,
                fix_hint="Loại bỏ nút bị thu hồi khỏi phạm vi xuất trước khi phát hành.",
            )
            continue

        exists_in_db = bool(n.get("in_graph")) or (nid and store.get_node(nid) is not None)
        if not exists_in_db and not nid.startswith("more:"):
            _issue(
                issues,
                group="source",
                severity="error" if require_evidence else "warning",
                code="MISSING_SOURCE_EVIDENCE",
                message=f"Nút '{lbl}' không đối chiếu được với nút thực trong đồ thị nguồn.",
                node_id=nid,
                label=lbl,
                fix_hint="Gắn lại node_id thật hoặc xóa nút không có trong đồ thị.",
            )
            continue
        if require_evidence and not nid.startswith("more:") and not rel:
            _issue(
                issues,
                group="source",
                severity="error",
                code="MISSING_SOURCE_EVIDENCE",
                message=f"Nút '{lbl}' thiếu neo tệp nguồn bắt buộc.",
                node_id=nid,
                label=lbl,
                fix_hint="Cung cấp neo file:line cho nút trong sơ đồ.",
            )
            continue
        matched += 1

    for e in edges:
        src = str(e.get("source") or "")
        dst = str(e.get("target") or "")
        ev_file = e.get("file")
        ev_line = e.get("line")
        if source is not None and isinstance(ev_file, str) and ev_file and not source.allows(ev_file):
            revoked_count += 1
            _issue(
                issues,
                group="source",
                severity="error",
                code="REVOKED_SOURCE_LEAK",
                message=f"Cạnh {src} → {dst} tham chiếu nguồn đã thu hồi ({ev_file}).",
                node_id=src,
                file=ev_file,
                line=ev_line if isinstance(ev_line, int) else None,
                fix_hint="Loại bỏ cạnh đi qua tệp đã bị thu hồi quyền.",
            )
            continue

        has_ev = (
            bool(e["has_evidence"])
            if "has_evidence" in e
            else (isinstance(ev_file, str) and bool(ev_file) and isinstance(ev_line, int) and ev_line >= 1)
        )
        if require_evidence and not has_ev:
            _issue(
                issues,
                group="source",
                severity="error",
                code="MISSING_SOURCE_EVIDENCE",
                message=f"Đường dẫn {src} → {dst} thiếu neo bằng chứng nguồn (file:line).",
                node_id=src,
                file=str(ev_file) if ev_file else None,
                line=ev_line if isinstance(ev_line, int) else None,
                fix_hint="Neo cạnh vào dòng gọi thật trong mã nguồn hoặc ẩn cạnh chưa chứng minh.",
            )
            continue
        matched += 1

    pct = round((100.0 * matched / total), 1) if total > 0 else 0.0
    return pct, revoked_count


def _load_public_annotations_for_review(
    data_dir: Path | None,
    project_id: str | None,
    source: SourcePolicy | None,
    allowed_files: set[str],
    allowed_node_ids: set[str],
) -> list[dict[str, Any]]:
    if data_dir is None or not project_id:
        return []
    app_db_path = Path(data_dir) / "app.db"
    if not app_db_path.is_file():
        return []
    out: list[dict[str, Any]] = []
    with closing(open_app_db(app_db_path, read_only=True)) as app_conn:
        for item in AppPrefsStore(app_conn).list_annotations(project_id, shared_only=True):
            rp = str(item.get("rel_path") or "")
            if source is not None and rp and not source.allows(rp):
                continue
            nid = item.get("node_id")
            if allowed_node_ids and nid and str(nid) not in allowed_node_ids and rp not in allowed_files:
                continue
            out.append(item)
    return out


def review_diagram(
    store: GraphStore,
    *,
    scope: Scope | None = None,
    root: Path | None = None,
    project_id: str | None = None,
    data_dir: Path | None = None,
    source: SourcePolicy | None = None,
    lang: str = "vi",
    layout: QualityLayoutOptions | None = None,
    svg_text: str | None = None,
    boxes: Sequence[dict[str, Any]] | None = None,
    candidate_nodes: Sequence[dict[str, Any]] | None = None,
    candidate_edges: Sequence[dict[str, Any]] | None = None,
    embedded_payloads: Sequence[str] | None = None,
    include_notes: bool = True,
    expected_revision: str | None = None,
    private_markers: Sequence[str] | None = None,
    require_evidence: bool = True,
    hidden_nodes_override: int | None = None,
    simplified_edges_override: int | None = None,
) -> dict[str, Any]:
    """Kiểm tra chất lượng sơ đồ 4 nhóm (`content`, `geometry`, `readability`, `source`) theo hợp đồng `DiagramReviewResult`."""
    eff_scope = scope or Scope()
    eff_layout = layout or QualityLayoutOptions()
    eff_source = source if source is not None else (SourcePolicy(root, store.last_exclude()) if root is not None else None)
    revision = compute_locked_revision(store, scope=eff_scope, source=eff_source)
    issues: list[dict[str, Any]] = []

    if expected_revision is not None and expected_revision != revision:
        _issue(
            issues,
            group="content",
            severity="error",
            code="REVISION_MISMATCH",
            message=f"Phiên bản đồ thị đã thay đổi ({expected_revision} != {revision}), cần dựng lại manifest.",
            fix_hint="Làm mới bản xem trước để khóa đúng revision hiện tại.",
        )

    if candidate_nodes is not None or candidate_edges is not None:
        nodes = [dict(n) for n in (candidate_nodes or ())]
        edges = [dict(e) for e in (candidate_edges or ())]
        hidden_nodes = int(hidden_nodes_override or 0)
        simplified_edges = int(simplified_edges_override or 0)
    else:
        nodes, edges, hidden_nodes, simplified_edges = _collect_store_candidates(store, eff_scope, eff_source)

    if not nodes:
        _issue(
            issues,
            group="content",
            severity="error",
            code="EMPTY_DIAGRAM_CONTENT",
            message="Không còn nút hợp lệ nào trong phạm vi xuất sau khi áp dụng SourcePolicy.",
            fix_hint="Mở rộng phạm vi xuất hoặc kiểm tra quy tắc loại trừ nguồn.",
        )

    if simplified_edges > 0 or hidden_nodes > 0:
        _issue(
            issues,
            group="readability",
            severity="info",
            code="DIAGRAM_SIMPLIFIED",
            message=f"Đã giản lược {simplified_edges} cạnh và ẩn {hidden_nodes} nút theo phạm vi/quyền nguồn.",
            fix_hint="Có thể thu hẹp phạm vi về một cộng đồng hoặc nút cụ thể để xem chi tiết hơn.",
        )

    source_match_pct, revoked_leaks = _check_source_and_evidence(
        store, nodes, edges, eff_source, require_evidence, issues
    )

    allowed_files = {str(n["file"]) for n in nodes if n.get("file")}
    allowed_node_ids = {str(n["id"]) for n in nodes}
    annotations = (
        _load_public_annotations_for_review(data_dir, project_id, eff_source, allowed_files, allowed_node_ids)
        if include_notes
        else []
    )

    needles = collect_private_needles(
        data_dir=data_dir, project_id=project_id, private_markers=private_markers
    )
    texts_to_scan: list[str] = [
        *(str(n.get("label") or "") for n in nodes),
        *(str(n.get("file") or "") for n in nodes),
        *(str(e.get("rationale") or "") for e in edges),
        *(str(a.get("body") or "") for a in annotations),
        *(str(p) for p in (embedded_payloads or ())),
    ]
    if svg_text:
        texts_to_scan.append(svg_text)

    leak_hits = count_private_markers(texts_to_scan, needles, check_secrets=True)
    private_marker_count = len(leak_hits) + revoked_leaks
    for _, leak_kind in leak_hits:
        _issue(
            issues,
            group="source",
            severity="error",
            code="PRIVATE_DATA_LEAK",
            message=f"Phát hiện dữ liệu riêng tư hoặc bí mật chưa lọc ({leak_kind}) trong nội dung/metadata xuất.",
            fix_hint="Bật bộ lọc ghi chú riêng và che bí mật trước khi xuất.",
        )

    for payload in [svg_text or "", *(embedded_payloads or ())]:
        if payload and scan_external_markup(payload):
            _issue(
                issues,
                group="source",
                severity="error",
                code="EXTERNAL_URL_OR_UNSAFE_MARKUP",
                message="Phát hiện URL ngoài, @import hoặc thẻ thực thi trong nội dung kết xuất.",
                fix_hint="Gỡ bỏ mọi liên kết mạng ngoài để bảo đảm xuất ngoại tuyến 100%.",
            )
            break

    overlapping_labels = 0
    clipped_labels = 0
    measured_geometry = False

    if boxes is not None:
        measured_geometry = True
        ov, cl = _check_explicit_boxes(
            boxes,
            issues,
            default_font_size=eff_layout.font_size,
            label_limit=eff_layout.label_limit,
            target_width=eff_layout.target_width,
            target_height=eff_layout.target_height,
        )
        overlapping_labels += ov
        clipped_labels += cl
    elif svg_text is not None:
        measured_geometry = True
        ov, cl = _check_svg_geometry_issues(
            svg_text,
            issues,
            target_width=eff_layout.target_width,
            target_height=eff_layout.target_height,
        )
        overlapping_labels += ov
        clipped_labels += cl
        if eff_layout.measure_geometry and nodes:
            for n in nodes:
                cleaned = " ".join(str(n.get("label") or "").split())
                truncated = _truncate(cleaned, eff_layout.label_limit)
                if truncated != cleaned:
                    clipped_labels += 1
                    is_vi = has_vietnamese_extended(cleaned)
                    _issue(
                        issues,
                        group="readability",
                        severity="error",
                        code="VIETNAMESE_LABEL_OVERFLOW" if is_vi else "LABEL_CLIPPED",
                        message=f"Nhãn '{cleaned}' bị cắt còn '{truncated}' do giới hạn {eff_layout.label_limit} ký tự.",
                        node_id=str(n.get("id") or ""),
                        label=cleaned,
                        file=str(n["file"]) if n.get("file") else None,
                        line=n.get("line") if isinstance(n.get("line"), int) else None,
                        fix_hint=f"Tăng label_limit lên tối thiểu {len(cleaned)} để hiển thị trọn vẹn nhãn.",
                    )
    elif eff_layout.measure_geometry and nodes:
        measured_geometry = True
        run = store.last_completed_run()
        commit_sha = str(run[1]) if run and run[1] else None
        arch_view = _build_arch_view_for_nodes(store, nodes, edges, eff_scope, eff_source, commit_sha)
        impl_map = {
            str(n["id"]): f"{n['file']}:{n.get('line') or 1}"
            for n in nodes
            if n.get("file")
        }
        rendered_svg = render_deterministic_svg(
            arch_view,
            store.conn.execute("SELECT ten FROM du_an LIMIT 1").fetchone()[0]
            if store.conn.execute("SELECT 1 FROM du_an LIMIT 1").fetchone()
            else "NexGraph",
            conn=store.conn,
            lang=lang,
            density=eff_layout.density,
            direction=eff_layout.direction,
            font_size=eff_layout.font_size,
            label_limit=eff_layout.label_limit,
            impl_overrides=impl_map,
        )
        ov, cl = _check_svg_geometry_issues(
            rendered_svg,
            issues,
            target_width=eff_layout.target_width,
            target_height=eff_layout.target_height,
        )
        overlapping_labels += ov
        clipped_labels += cl

        # Kiểm tra xem nhãn tiếng Việt / nhãn dài có bị cắt bởi `label_limit` không.
        for b in arch_view.blocks:
            cleaned = " ".join(b.label.split())
            truncated = _truncate(cleaned, eff_layout.label_limit)
            if truncated != cleaned:
                clipped_labels += 1
                is_vi = has_vietnamese_extended(cleaned)
                _issue(
                    issues,
                    group="readability",
                    severity="error",
                    code="VIETNAMESE_LABEL_OVERFLOW" if is_vi else "LABEL_CLIPPED",
                    message=f"Nhãn '{cleaned}' bị cắt còn '{truncated}' do giới hạn {eff_layout.label_limit} ký tự.",
                    node_id=b.id,
                    label=cleaned,
                    fix_hint=f"Tăng label_limit lên tối thiểu {len(cleaned)} để hiển thị trọn vẹn nhãn.",
                )
    else:
        measured_geometry = False
        _issue(
            issues,
            group="geometry",
            severity="warning",
            code="GEOMETRY_NOT_MEASURED",
            message="Chưa đo hình học tại đích kết xuất; không tuyên bố đạt về bố cục.",
            fix_hint="Bật measure_geometry=True hoặc cung cấp SVG/tọa độ hộp để đo kiểm.",
        )

    fail_closed_blocked = any(item["severity"] == "error" for item in issues)
    suggestions: list[str] = []
    for item in issues:
        hint = item.get("fix_hint")
        if hint and hint not in suggestions:
            suggestions.append(str(hint))

    return {
        "revision": revision,
        "measured_geometry": measured_geometry,
        "fail_closed_blocked": fail_closed_blocked,
        "issues": issues,
        "stats": {
            "source_match_pct": source_match_pct,
            "simplified_edges": simplified_edges,
            "hidden_nodes": hidden_nodes,
            "overlapping_labels": overlapping_labels,
            "clipped_labels": clipped_labels,
            "private_marker_count": private_marker_count,
        },
        "fix_suggestions": suggestions,
    }


def has_non_overridable_errors(review_result: dict[str, Any]) -> bool:
    """Trả True nếu còn lỗi bảo mật/rò rỉ/nguồn bắt buộc không được phép bỏ qua."""
    return any(
        issue.get("severity") == "error" and issue.get("code") in NON_OVERRIDABLE_CODES
        for issue in review_result.get("issues") or ()
    )
