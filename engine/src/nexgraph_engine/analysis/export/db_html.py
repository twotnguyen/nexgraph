"""Xuất lược đồ Database Schema 100% offline theo chuẩn `diagram-design` (MIT): HTML, SVG, Mermaid, SQL DDL, Markdown."""
from __future__ import annotations

import html
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.export.db_docs import render_db_markdown

DbExportFormat = Literal["html", "svg", "mermaid", "sql", "markdown", "csv", "mermaid-seq", "mermaid-dfd", "docx"]
DbExportTheme = Literal["light", "dark"]

_FONT_SANS = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
_FONT_SERIF = "Georgia, 'Times New Roman', ui-serif, serif"
_FONT_MONO = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace"

_HEADER_H = 28
_ROW_H = 24
_INDEX_HEADER_H = 22
_INDEX_ROW_H = 16
_INDEX_BOTTOM_PAD = 8
_MAX_VISIBLE_COLS = 12
_TABLE_W = 264
_COL_GAP_X = 128
_ROW_GAP_Y = 64
_MARGIN_X = 48
_MARGIN_Y = 48
_LEGEND_H = 68


@dataclass(frozen=True)
class _Palette:
    paper: str
    card: str
    ink: str
    muted: str
    accent: str
    warn: str


_PALETTES: dict[DbExportTheme, _Palette] = {
    "light": _Palette(
        paper="#f5f5f5",
        card="#ffffff",
        ink="#2d3142",
        muted="#4f5d75",
        accent="#bf4520",
        warn="#b45309",
    ),
    "dark": _Palette(
        paper="#2d3142",
        card="#393e53",
        ink="#f5f5f5",
        muted="#bfc0c0",
        accent="#f08a59",
        warn="#f59e0b",
    ),
}


@dataclass
class _TableBox:
    table: dict[str, Any]
    x: float
    y: float
    w: float
    h: float
    visible_cols: list[dict[str, Any]]
    hidden_count: int
    col_y: dict[str, float]


@dataclass(frozen=True)
class _HorizSeg:
    y: float
    x1: float
    x2: float


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    if not slug or not slug[0].isalpha():
        slug = f"ng-{slug or 'db'}"
    return slug[:40]


def _esc(text: str) -> str:
    return html.escape(text, quote=True)


def _truncate(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    return text[: max(1, max_chars - 1)] + "…"


def _table_height(table: dict[str, Any]) -> tuple[int, list[dict[str, Any]], int]:
    cols = list(table.get("columns") or [])
    if len(cols) > _MAX_VISIBLE_COLS:
        # Ưu tiên giữ PK/FK ở đầu danh sách hiển thị để các đường FK luôn neo đúng dòng cột.
        key_cols = [c for c in cols if c.get("is_pk") or c.get("is_fk")]
        other_cols = [c for c in cols if not (c.get("is_pk") or c.get("is_fk"))]
        visible = (key_cols + other_cols)[: _MAX_VISIBLE_COLS]
        hidden = len(cols) - len(visible)
    else:
        visible = cols
        hidden = 0
    rows = len(visible) + (1 if hidden > 0 else 0)
    h = _HEADER_H + max(1, rows) * _ROW_H
    indexes = list(table.get("indexes") or [])
    if indexes:
        h += _INDEX_HEADER_H + len(indexes[:6]) * _INDEX_ROW_H + _INDEX_BOTTOM_PAD
    return h, visible, hidden


def _compute_layout(schema: dict[str, Any]) -> tuple[list[_TableBox], list[tuple[str, float, float, float, float]], float, float]:
    """Bố cục lưới phân nhóm theo schema để các bảng không đè nhau và chừa kênh đi dây FK rõ ràng."""
    tables = list(schema.get("tables") or [])
    if not tables:
        return [], [], 760.0, 220.0

    # Sắp bảng theo nhóm schema (public trước) và đặt bảng nhiều quan hệ gần nhau.
    schemas_order = list(schema.get("schemas") or [])
    grouped: dict[str, list[dict[str, Any]]] = {}
    for t in tables:
        grouped.setdefault(t["schema"], []).append(t)
    ordered_schemas = [s for s in schemas_order if s in grouped] + sorted(s for s in grouped if s not in schemas_order)

    boxes: list[_TableBox] = []
    group_rects: list[tuple[str, float, float, float, float]] = []
    multi_schema = len(ordered_schemas) >= 2

    cursor_y = float(_MARGIN_Y)
    max_right = float(_MARGIN_X + _TABLE_W)

    for sname in ordered_schemas:
        members = sorted(grouped[sname], key=lambda t: t["name"].lower())
        draw_group = (sname != "public") or multi_schema
        pad_top = 34.0 if draw_group else 0.0
        pad_side = 18.0 if draw_group else 0.0
        cols_per_row = min(3, max(1, len(members)))
        group_x = float(_MARGIN_X)
        group_y = cursor_y
        cur_y = group_y + pad_top
        group_max_x = group_x + pad_side

        for row_start in range(0, len(members), cols_per_row):
            row_tables = members[row_start : row_start + cols_per_row]
            row_max_h = 0.0
            for col_idx, tbl in enumerate(row_tables):
                h, visible, hidden = _table_height(tbl)
                tx = group_x + pad_side + col_idx * (_TABLE_W + _COL_GAP_X)
                ty = cur_y
                col_y_map: dict[str, float] = {}
                for r_idx, col in enumerate(visible):
                    col_y_map[col["id"]] = ty + _HEADER_H + r_idx * _ROW_H + _ROW_H / 2
                # Cột bị gộp vào `+ N more columns` neo về đúng dòng overflow.
                overflow_y = ty + _HEADER_H + len(visible) * _ROW_H + _ROW_H / 2 if hidden > 0 else ty + _HEADER_H / 2
                for col in tbl.get("columns") or []:
                    col_y_map.setdefault(col["id"], overflow_y)
                boxes.append(_TableBox(tbl, tx, ty, float(_TABLE_W), float(h), visible, hidden, col_y_map))
                row_max_h = max(row_max_h, float(h))
                group_max_x = max(group_max_x, tx + _TABLE_W + pad_side)
                max_right = max(max_right, tx + _TABLE_W + pad_side)
            cur_y += row_max_h + _ROW_GAP_Y

        group_bottom = cur_y - _ROW_GAP_Y + (pad_side if draw_group else 0.0)
        if draw_group:
            group_rects.append((sname.upper(), group_x, group_y, group_max_x - group_x, group_bottom - group_y))
            cursor_y = group_bottom + _ROW_GAP_Y
        else:
            cursor_y = group_bottom + _ROW_GAP_Y

    canvas_w = max(920.0, max_right + _MARGIN_X + 40.0)
    canvas_h = max(360.0, cursor_y + _LEGEND_H + 16.0)
    return boxes, group_rects, canvas_w, canvas_h


def _choose_sides(src: _TableBox, dst: _TableBox) -> tuple[str, str]:
    if src.table["id"] == dst.table["id"]:
        return "right", "right"
    if src.x + src.w <= dst.x:
        return "right", "left"
    if dst.x + dst.w <= src.x:
        return "left", "right"
    return "right", "right"


def _anchor_offsets(count: int) -> list[float]:
    """Tách đối xứng quanh tâm dòng 24px (±8px khi có 2 FK neo cùng cột/cạnh)."""
    if count <= 1:
        return [0.0]
    if count == 2:
        return [-8.0, 8.0]
    step = 16.0 / (count - 1)
    return [-8.0 + i * step for i in range(count)]


def _orthogonal_path_with_bridges(
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    lane_x: float,
    prior_hsegs: list[_HorizSeg],
) -> tuple[str, list[_HorizSeg]]:
    """Tạo đường vuông góc bo góc r=8px kèm cầu nhảy (bridge arc) nếu đoạn dọc cắt đoạn ngang trước đó."""
    r = 8.0
    new_hsegs = [
        _HorizSeg(y=y1, x1=min(x1, lane_x), x2=max(x1, lane_x)),
        _HorizSeg(y=y2, x1=min(x2, lane_x), x2=max(x2, lane_x)),
    ]
    if abs(y1 - y2) < 1.0:
        return f"M {x1:.1f},{y1:.1f} H {x2:.1f}", [_HorizSeg(y=y1, x1=min(x1, x2), x2=max(x1, x2))]

    dy = y2 - y1
    dir_y = 1.0 if dy > 0 else -1.0
    dir_x1 = 1.0 if lane_x >= x1 else -1.0
    dir_x2 = 1.0 if x2 >= lane_x else -1.0
    rad = min(r, abs(lane_x - x1) / 2.0, abs(x2 - lane_x) / 2.0, abs(dy) / 2.0)

    parts = [f"M {x1:.1f},{y1:.1f}"]
    if rad >= 2.0:
        parts.append(f"H {lane_x - dir_x1 * rad:.1f}")
        parts.append(f"Q {lane_x:.1f},{y1:.1f} {lane_x:.1f},{y1 + dir_y * rad:.1f}")
    else:
        parts.append(f"H {lane_x:.1f}")

    # Kiểm tra giao cắt giữa đoạn dọc tại `lane_x` và các đoạn ngang trước đó để vẽ bridge arc.
    v_top = min(y1, y2) + max(rad, 10.0)
    v_bot = max(y1, y2) - max(rad, 10.0)
    crossings = sorted(
        {
            round(seg.y, 1)
            for seg in prior_hsegs
            if seg.x1 + 4.0 < lane_x < seg.x2 - 4.0 and v_top < seg.y < v_bot
        },
        reverse=(dir_y < 0),
    )
    for cy in crossings:
        if dir_y > 0:
            parts.append(f"V {cy - 8.0:.1f} a 8,8 0 0,1 0,16")
        else:
            parts.append(f"V {cy + 8.0:.1f} a 8,8 0 0,0 0,-16")

    if rad >= 2.0:
        parts.append(f"V {y2 - dir_y * rad:.1f}")
        parts.append(f"Q {lane_x:.1f},{y2:.1f} {lane_x + dir_x2 * rad:.1f},{y2:.1f}")
    else:
        parts.append(f"V {y2:.1f}")
    parts.append(f"H {x2:.1f}")
    return " ".join(parts), new_hsegs


def _render_connectors(
    relations: list[dict[str, Any]],
    box_by_id: dict[str, _TableBox],
    pal: _Palette,
    slug: str,
) -> tuple[list[str], list[str]]:
    """Dựng các đường nối FK column-to-column (offset ±8px + bridge arc) và nhãn masked."""
    # Gom theo đầu neo `(table_id, col_id, side)` để áp offset ±8px khi nhiều FK neo cùng cột.
    side_cache: list[tuple[dict[str, Any], _TableBox, _TableBox, str, str]] = []
    port_groups: dict[tuple[str, str, str], list[int]] = {}
    for rel in relations:
        src = box_by_id.get(rel["source_table_id"])
        dst = box_by_id.get(rel["target_table_id"])
        if src is None or dst is None:
            continue
        s_side, d_side = _choose_sides(src, dst)
        side_cache.append((rel, src, dst, s_side, d_side))
        port_groups.setdefault((src.table["id"], rel["source_column_id"], s_side), []).append(len(side_cache) - 1)
        port_groups.setdefault((dst.table["id"], rel["target_column_id"], d_side), []).append(len(side_cache) - 1)

    src_offset: dict[int, float] = {}
    dst_offset: dict[int, float] = {}
    for key, edge_indices in port_groups.items():
        offsets = _anchor_offsets(len(edge_indices))
        for e_i, off in zip(edge_indices, offsets, strict=False):
            rel, src, dst, s_side, d_side = side_cache[e_i]
            if key == (src.table["id"], rel["source_column_id"], s_side):
                src_offset[e_i] = off
            if key == (dst.table["id"], rel["target_column_id"], d_side):
                dst_offset[e_i] = off

    path_elems: list[str] = []
    label_elems: list[str] = []
    prior_hsegs: list[_HorizSeg] = []

    for e_i, (rel, src, dst, s_side, d_side) in enumerate(side_cache):
        x1 = src.x + src.w if s_side == "right" else src.x
        x2 = dst.x + dst.w if d_side == "right" else dst.x
        y1 = src.col_y.get(rel["source_column_id"], src.y + _HEADER_H / 2) + src_offset.get(e_i, 0.0)
        y2 = dst.col_y.get(rel["target_column_id"], dst.y + _HEADER_H / 2) + dst_offset.get(e_i, 0.0)

        lane_shift = ((e_i % 5) - 2) * 14.0
        if s_side == "right" and d_side == "right":
            lane_x = max(x1, x2) + 26.0 + (e_i % 4) * 18.0
        elif s_side == "left" and d_side == "left":
            lane_x = min(x1, x2) - 26.0 - (e_i % 4) * 18.0
        else:
            lane_x = (x1 + x2) / 2.0 + lane_shift

        d_str, new_hsegs = _orthogonal_path_with_bridges(x1, y1, x2, y2, lane_x, prior_hsegs)
        prior_hsegs.extend(new_hsegs)

        action = rel.get("on_delete") or "NO ACTION"
        if action == "CASCADE":
            stroke, width, dash, marker = pal.accent, "1.2", "", f"url(#{slug}-arrow-accent)"
        elif action in ("SET NULL", "SET DEFAULT"):
            stroke, width, dash, marker = pal.warn, "1", ' stroke-dasharray="5,3"', f"url(#{slug}-arrow-warn)"
        else:
            stroke, width, dash, marker = pal.muted, "1", "", f"url(#{slug}-arrow)"

        path_elems.append(
            f'      <path d="{d_str}" fill="none" stroke="{stroke}" stroke-width="{width}"{dash} marker-end="{marker}"/>'
        )
        label_text = f"ON DELETE {action}"
        lw = max(84.0, len(label_text) * 5.2 + 12.0)
        lx = lane_x
        ly = (y1 + y2) / 2.0 - 8.0 + ((e_i % 3) - 1) * 14.0
        label_elems.append(
            f'      <rect x="{lx - lw / 2:.1f}" y="{ly - 9:.1f}" width="{lw:.1f}" height="12" rx="2" fill="{pal.paper}"/>'
        )
        label_elems.append(
            f'      <text x="{lx:.1f}" y="{ly:.1f}" fill="{stroke}" font-size="8" font-family="{_FONT_MONO}" '
            f'text-anchor="middle" letter-spacing="0.06em">{_esc(label_text)}</text>'
        )

    return path_elems, label_elems


def _render_table_box(box: _TableBox, pal: _Palette) -> list[str]:
    tbl = box.table
    x, y, w, h = box.x, box.y, box.w, box.h
    has_cascade = bool(tbl.get("has_cascade_in"))
    hdr_fill = pal.accent if has_cascade else pal.ink
    hdr_opacity = "0.08" if has_cascade else "0.04"
    badge = str(tbl.get("kind") or "table").upper()
    badge_w = max(40, len(badge) * 6 + 10)

    out = [
        f'      <rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="6" fill="{pal.card}" stroke="{pal.ink}" stroke-width="1"/>',
        f'      <rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{_HEADER_H}" rx="6" fill="{hdr_fill}" fill-opacity="{hdr_opacity}" stroke="none"/>',
        f'      <rect x="{x:.1f}" y="{y + _HEADER_H - 8:.1f}" width="{w:.1f}" height="8" fill="{hdr_fill}" fill-opacity="{hdr_opacity}" stroke="none"/>',
        f'      <line x1="{x:.1f}" y1="{y + _HEADER_H:.1f}" x2="{x + w:.1f}" y2="{y + _HEADER_H:.1f}" stroke="{pal.ink}" stroke-opacity="0.22" stroke-width="1"/>',
        f'      <text x="{x + 12:.1f}" y="{y + 18:.1f}" fill="{pal.ink}" font-size="12" font-weight="600" font-family="{_FONT_SANS}">{_esc(_truncate(tbl["full_name"], 26))}</text>',
        f'      <rect x="{x + w - badge_w - 10:.1f}" y="{y + 8:.1f}" width="{badge_w}" height="12" rx="2" fill="none" stroke="{pal.ink}" stroke-opacity="0.40" stroke-width="0.8"/>',
        f'      <text x="{x + w - badge_w / 2 - 10:.1f}" y="{y + 17:.1f}" fill="{pal.ink}" fill-opacity="0.8" font-size="8" font-family="{_FONT_MONO}" text-anchor="middle" letter-spacing="0.08em">{_esc(badge)}</text>',
    ]

    cur_y = y + _HEADER_H
    for r_idx, col in enumerate(box.visible_cols):
        if r_idx % 2 == 0:
            out.append(
                f'      <rect x="{x:.1f}" y="{cur_y:.1f}" width="{w:.1f}" height="{_ROW_H}" fill="{pal.ink}" fill-opacity="0.02"/>'
            )
        out.append(
            f'      <text x="{x + 12:.1f}" y="{cur_y + 16:.1f}" fill="{pal.ink}" font-size="12" font-family="{_FONT_SANS}">{_esc(_truncate(col["name"], 15))}</text>'
        )
        chips: list[str] = []
        if col.get("is_pk"):
            chips.append("PK")
        if col.get("is_fk"):
            chips.append("FK")
        if col.get("is_unique") and not col.get("is_pk"):
            chips.append("UQ")
        if not col.get("is_nullable") and not col.get("is_pk"):
            chips.append("NN")
        chip_x = x + 122.0
        for chip in chips[:3]:
            out.append(
                f'      <rect x="{chip_x:.1f}" y="{cur_y + 6:.1f}" width="20" height="12" rx="2" fill="none" stroke="{pal.ink}" stroke-opacity="0.35" stroke-width="0.8"/>'
            )
            out.append(
                f'      <text x="{chip_x + 10:.1f}" y="{cur_y + 15:.1f}" fill="{pal.ink}" fill-opacity="0.75" font-size="8" font-family="{_FONT_MONO}" text-anchor="middle">{chip}</text>'
            )
            chip_x += 23.0
        out.append(
            f'      <text x="{x + w - 12:.1f}" y="{cur_y + 16:.1f}" fill="{pal.muted}" font-size="9" font-family="{_FONT_MONO}" text-anchor="end">{_esc(_truncate(str(col.get("data_type") or "unknown"), 14))}</text>'
        )
        cur_y += _ROW_H

    if box.hidden_count > 0:
        out.append(
            f'      <rect x="{x:.1f}" y="{cur_y:.1f}" width="{w:.1f}" height="{_ROW_H}" fill="{pal.ink}" fill-opacity="0.02"/>'
        )
        out.append(
            f'      <text x="{x + 12:.1f}" y="{cur_y + 16:.1f}" fill="{pal.muted}" font-size="9" font-family="{_FONT_MONO}">+ {box.hidden_count} more columns</text>'
        )
        cur_y += _ROW_H

    indexes = list(tbl.get("indexes") or [])[:6]
    if indexes:
        out.append(
            f'      <line x1="{x:.1f}" y1="{cur_y:.1f}" x2="{x + w:.1f}" y2="{cur_y:.1f}" stroke="{pal.ink}" stroke-opacity="0.12" stroke-width="0.8"/>'
        )
        out.append(
            f'      <text x="{x + 12:.1f}" y="{cur_y + 14:.1f}" fill="{pal.muted}" font-size="8" font-family="{_FONT_MONO}" letter-spacing="0.14em">INDEXES</text>'
        )
        iy = cur_y + _INDEX_HEADER_H + 6
        for idx in indexes:
            out.append(
                f'      <text x="{x + 12:.1f}" y="{iy:.1f}" fill="{pal.muted}" font-size="9" font-family="{_FONT_MONO}">{_esc(_truncate(idx["name"], 34))}</text>'
            )
            iy += _INDEX_ROW_H

    return out


def _render_legend(canvas_w: float, canvas_h: float, pal: _Palette) -> list[str]:
    ly = canvas_h - _LEGEND_H
    return [
        f'      <line x1="{_MARGIN_X}" y1="{ly:.1f}" x2="{canvas_w - _MARGIN_X:.1f}" y2="{ly:.1f}" stroke="{pal.ink}" stroke-opacity="0.10" stroke-width="0.8"/>',
        f'      <text x="{_MARGIN_X}" y="{ly + 16:.1f}" fill="{pal.muted}" font-size="8" font-family="{_FONT_MONO}" letter-spacing="0.18em">LEGEND</text>',
        f'      <rect x="{_MARGIN_X}" y="{ly + 30:.1f}" width="20" height="12" rx="2" fill="{pal.card}" stroke="{pal.ink}" stroke-width="1"/>',
        f'      <text x="{_MARGIN_X + 28}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">Table</text>',
        f'      <rect x="{_MARGIN_X + 112}" y="{ly + 30:.1f}" width="20" height="12" rx="2" fill="{pal.ink}" fill-opacity="0.02" stroke="{pal.ink}" stroke-opacity="0.35" stroke-width="0.8" stroke-dasharray="3,3"/>',
        f'      <text x="{_MARGIN_X + 140}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">Schema group</text>',
        f'      <rect x="{_MARGIN_X + 256}" y="{ly + 30:.1f}" width="20" height="12" rx="2" fill="none" stroke="{pal.ink}" stroke-opacity="0.35" stroke-width="0.8"/>',
        f'      <text x="{_MARGIN_X + 266}" y="{ly + 39:.1f}" fill="{pal.ink}" fill-opacity="0.75" font-size="8" font-family="{_FONT_MONO}" text-anchor="middle">PK</text>',
        f'      <text x="{_MARGIN_X + 284}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">Constraint chip</text>',
        f'      <line x1="{_MARGIN_X + 404}" y1="{ly + 36:.1f}" x2="{_MARGIN_X + 424}" y2="{ly + 36:.1f}" stroke="{pal.muted}" stroke-width="1"/>',
        f'      <text x="{_MARGIN_X + 432}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">Foreign key</text>',
        f'      <line x1="{_MARGIN_X + 528}" y1="{ly + 36:.1f}" x2="{_MARGIN_X + 548}" y2="{ly + 36:.1f}" stroke="{pal.accent}" stroke-width="1.2"/>',
        f'      <text x="{_MARGIN_X + 556}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">ON DELETE CASCADE</text>',
        f'      <line x1="{_MARGIN_X + 696}" y1="{ly + 36:.1f}" x2="{_MARGIN_X + 716}" y2="{ly + 36:.1f}" stroke="{pal.warn}" stroke-width="1" stroke-dasharray="4,2"/>',
        f'      <text x="{_MARGIN_X + 724}" y="{ly + 39:.1f}" fill="{pal.muted}" font-size="8.5" font-family="{_FONT_SANS}">SET NULL</text>',
    ]


def render_db_svg(
    schema: dict[str, Any],
    title: str,
    *,
    theme: DbExportTheme = "light",
    slug: str = "nexgraph-db",
    standalone: bool = True,
) -> str:
    """Dựng SVG chuẩn SVG 1.1 tự chứa 100% offline (`<defs>` gắn tiền tố duy nhất, không dùng `rgba()`)."""
    pal = _PALETTES[theme]
    prefix = f"{_slugify(slug)}-{theme}"
    boxes, group_rects, canvas_w, canvas_h = _compute_layout(schema)
    box_by_id = {b.table["id"]: b for b in boxes}
    stats = schema.get("stats") or {}
    desc = (
        f"Physical database schema for {title}: {stats.get('tables', 0)} tables, "
        f"{stats.get('views', 0)} views, {stats.get('foreign_keys', 0)} foreign keys."
    )

    lines = [
        f'<svg id="{prefix}-root" viewBox="0 0 {int(canvas_w)} {int(canvas_h)}" xmlns="http://www.w3.org/2000/svg" '
        f'role="img" aria-labelledby="{prefix}-title {prefix}-desc">',
        f'  <title id="{prefix}-title">{_esc(title)}</title>',
        f'  <desc id="{prefix}-desc">{_esc(desc)}</desc>',
        "  <defs>",
        f'    <marker id="{prefix}-arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{pal.muted}"/></marker>',
        f'    <marker id="{prefix}-arrow-accent" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{pal.accent}"/></marker>',
        f'    <marker id="{prefix}-arrow-warn" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{pal.warn}"/></marker>',
        "  </defs>",
        f'  <rect width="100%" height="100%" fill="{pal.paper}"/>',
    ]

    for g_label, gx, gy, gw, gh in group_rects:
        lines.append(
            f'      <rect x="{gx:.1f}" y="{gy:.1f}" width="{gw:.1f}" height="{gh:.1f}" rx="8" '
            f'fill="{pal.ink}" fill-opacity="0.02" stroke="{pal.ink}" stroke-opacity="0.20" stroke-width="0.8" stroke-dasharray="4,4"/>'
        )
        lines.append(
            f'      <text x="{gx + 12:.1f}" y="{gy + 18:.1f}" fill="{pal.muted}" font-size="8" font-family="{_FONT_MONO}" letter-spacing="0.14em">{_esc(g_label)}</text>'
        )

    if boxes:
        path_elems, label_elems = _render_connectors(list(schema.get("relations") or []), box_by_id, pal, prefix)
        lines.extend(path_elems)
        lines.extend(label_elems)
        for box in boxes:
            lines.extend(_render_table_box(box, pal))
    else:
        lines.append(
            f'      <text x="{canvas_w / 2:.1f}" y="110" fill="{pal.muted}" font-size="13" font-family="{_FONT_SANS}" text-anchor="middle">No database tables detected in this project</text>'
        )

    lines.extend(_render_legend(canvas_w, canvas_h, pal))
    lines.append("</svg>")
    svg = "\n".join(lines)
    if standalone:
        svg = '<?xml version="1.0" encoding="UTF-8"?>\n' + svg
        ET.fromstring(svg)  # xác nhận XML chuẩn hợp lệ trước khi trả ra ngoài
    return svg


def render_db_html(
    schema: dict[str, Any],
    title: str,
    *,
    theme: DbExportTheme = "light",
    slug: str = "nexgraph-db",
) -> str:
    """Xuất tệp HTML tự chứa 100% offline (0 Google Fonts CDN, 0 `<script>` ngoài) phong cách Editorial Precision."""
    pal = _PALETTES[theme]
    schemas_label = " + ".join(schema.get("schemas") or ["public"])
    heading = f"{title} · {schemas_label}"
    svg_body = render_db_svg(schema, heading, theme=theme, slug=slug, standalone=False)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{_esc(heading)} · database schema</title>
  <style>
    *, *::before, *::after {{ box-sizing: border-box; margin: 0; padding: 0; }}
    :root {{
      --color-paper: {pal.paper};
      --color-ink: {pal.ink};
      --color-muted: {pal.muted};
      --color-accent: {pal.accent};
      --font-sans: {_FONT_SANS};
      --font-serif: {_FONT_SERIF};
      --font-mono: {_FONT_MONO};
    }}
    body {{
      font-family: var(--font-sans);
      background: var(--color-paper);
      color: var(--color-ink);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2.5rem 2rem;
    }}
    .frame {{ max-width: 1320px; width: 100%; overflow-x: auto; }}
    .eyebrow {{
      font-family: var(--font-mono);
      font-size: 0.68rem;
      font-weight: 500;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: var(--color-muted);
      margin-bottom: 0.4rem;
    }}
    h1 {{
      font-family: var(--font-serif);
      font-size: clamp(1.4rem, 2.2vw + 0.7rem, 2rem);
      font-weight: 400;
      letter-spacing: -0.02em;
      line-height: 1.15;
      color: var(--color-ink);
      margin-bottom: 1.25rem;
    }}
    svg {{ width: 100%; min-width: 880px; display: block; }}
  </style>
</head>
<body>
  <div class="frame">
    <p class="eyebrow">Database schema · NexGraph</p>
    <h1>{_esc(heading)}</h1>
    {svg_body}
  </div>
</body>
</html>
"""


def _mermaid_ident(full_name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", full_name)


def render_db_mermaid(schema: dict[str, Any]) -> str:
    """Xuất Mermaid `erDiagram` chuẩn với kiểu cột, nhãn PK/FK/UK và quan hệ ON DELETE."""
    lines = ["erDiagram"]
    tables_by_id = {t["id"]: t for t in schema.get("tables") or []}
    for rel in schema.get("relations") or []:
        src = tables_by_id.get(rel["source_table_id"])
        dst = tables_by_id.get(rel["target_table_id"])
        if src is None or dst is None:
            continue
        label = f"{rel['source_column_name']} (ON DELETE {rel['on_delete']})"
        lines.append(f'    {_mermaid_ident(dst["full_name"])} ||--o{{ {_mermaid_ident(src["full_name"])} : "{label}"')
    for tbl in schema.get("tables") or []:
        lines.append(f"    {_mermaid_ident(tbl['full_name'])} {{")
        for col in tbl.get("columns") or []:
            dtype = re.sub(r"\s+", "_", str(col.get("data_type") or "unknown"))
            cname = re.sub(r"\s+", "_", str(col["name"]))
            keys = []
            if col.get("is_pk"):
                keys.append("PK")
            if col.get("is_fk"):
                keys.append("FK")
            if col.get("is_unique") and not col.get("is_pk"):
                keys.append("UK")
            key_str = (" " + ",".join(keys)) if keys else ""
            lines.append(f"        {dtype} {cname}{key_str}")
        lines.append("    }")
    return "\n".join(lines) + "\n"


def render_db_sql(schema: dict[str, Any]) -> str:
    """Xuất SQL DDL chuẩn tái tạo bảng, khóa chính, khóa ngoại (`ON DELETE`) và chỉ mục."""
    blocks: list[str] = ["-- Generated by NexGraph Database Schema Export"]
    rels_by_src: dict[str, list[dict[str, Any]]] = {}
    tables_by_id = {t["id"]: t for t in schema.get("tables") or []}
    for rel in schema.get("relations") or []:
        rels_by_src.setdefault(rel["source_table_id"], []).append(rel)

    for tbl in schema.get("tables") or []:
        full = tbl["full_name"]
        if tbl.get("kind") == "view":
            col_names = ", ".join(c["name"] for c in tbl.get("columns") or [])
            cols_clause = f" ({col_names})" if col_names else ""
            blocks.append(f"CREATE VIEW {full}{cols_clause} AS\nSELECT {col_names or '*'};")
            continue

        pk_cols = [c["name"] for c in tbl.get("columns") or [] if c.get("is_pk")]
        defs: list[str] = []
        for col in tbl.get("columns") or []:
            parts = [f"    {col['name']} {col.get('data_type') or 'text'}"]
            if len(pk_cols) == 1 and col.get("is_pk"):
                parts.append("PRIMARY KEY")
            if not col.get("is_nullable") and not col.get("is_pk"):
                parts.append("NOT NULL")
            if col.get("is_unique") and not col.get("is_pk"):
                parts.append("UNIQUE")
            if col.get("default_value") is not None:
                parts.append(f"DEFAULT {col['default_value']}")
            defs.append(" ".join(parts))
        if len(pk_cols) > 1:
            defs.append(f"    PRIMARY KEY ({', '.join(pk_cols)})")
        for rel in rels_by_src.get(tbl["id"], ()):
            dst = tables_by_id.get(rel["target_table_id"])
            if dst is None:
                continue
            cname = f"CONSTRAINT {rel['constraint_name']} " if rel.get("constraint_name") else ""
            on_del = rel.get("on_delete") or "NO ACTION"
            on_upd = rel.get("on_update") or "NO ACTION"
            defs.append(
                f"    {cname}FOREIGN KEY ({rel['source_column_name']}) "
                f"REFERENCES {dst['full_name']} ({rel['target_column_name']}) "
                f"ON DELETE {on_del} ON UPDATE {on_upd}"
            )
        blocks.append(f"CREATE TABLE {full} (\n" + ",\n".join(defs) + "\n);")
        for idx in tbl.get("indexes") or []:
            uq = "UNIQUE " if idx.get("is_unique") else ""
            idx_cols = ", ".join(idx.get("columns") or [])
            if idx_cols:
                blocks.append(f"CREATE {uq}INDEX {idx['name']} ON {full} ({idx_cols});")
    return "\n\n".join(blocks) + "\n"


def export_db_schema(
    schema: dict[str, Any],
    project_name: str,
    *,
    fmt: DbExportFormat = "html",
    theme: DbExportTheme = "light",
    out_dir: Path | None = None,
    lang: Literal["vi", "en"] = "vi",
) -> dict[str, Any]:
    """Sinh nội dung và ghi tệp (nếu `out_dir` được truyền) cho 5 định dạng: `html`, `svg`, `mermaid`, `sql`, `markdown`.

    `lang` chỉ ảnh hưởng `markdown` (tiêu đề và nhãn cột); bốn định dạng sơ đồ vẫn dùng nhãn cố định như trước."""
    if fmt == "csv":
        # CSV là của Ma trận CRUD (cần dữ liệu ma trận, không phải lược đồ): đi qua `export_crud_csv`, không qua hàm này.
        raise ValueError("csv chỉ dành cho Ma trận CRUD")
    if fmt == "docx":
        # DOCX là tệp nhị phân và cần thêm chẩn đoán: đi qua `export_db_docx`, không qua hàm này.
        raise ValueError("docx đi qua export_db_docx")
    if fmt in ("mermaid-seq", "mermaid-dfd"):
        # Sequence/DFD cần dữ liệu luồng (không phải lược đồ): đi qua `export_flow_mermaid`, không qua hàm này.
        raise ValueError(f"{fmt} chỉ dành cho Luồng truy cập dữ liệu và DFD")
    slug = _slugify(project_name)
    if fmt == "html":
        content = render_db_html(schema, project_name, theme=theme, slug=slug)
        ext = "html"
    elif fmt == "svg":
        content = render_db_svg(schema, project_name, theme=theme, slug=slug, standalone=True)
        ext = "svg"
    elif fmt == "mermaid":
        content = render_db_mermaid(schema)
        ext = "mmd"
    elif fmt == "markdown":
        content = render_db_markdown(schema, project_name, lang=lang)
        ext = "md"
    else:
        content = render_db_sql(schema)
        ext = "sql"

    written: list[str] = []
    if out_dir is not None:
        out_path = Path(out_dir) / f"{slug}-db-schema.{ext}"
        out_path.write_text(content, encoding="utf-8")
        written.append(str(out_path))
    return {
        "path": written[0] if written else "",
        "format": fmt,
        "theme": theme,
        "bytes": len(content.encode("utf-8")),
        "tables": len(schema.get("tables") or ()),
        "files": written,
        "content": content,
    }
