"""Deterministic SVG Emitter for NexGraph Architecture views (W3.3).

Clean-room architecture diagram emitter inspired by `diagram-design` (MIT):
- Orthogonal 4px grid layout (every coordinate & box dimension divisible by 4).
- Primary block budget <= 12 with explicit fidelity ledger (`+N mục` / `+N items`).
- Semantic `data-node-id`, `data-kind`, and `data-impl="file:line"` attributes.
- Full accessibility (`role="img"`, `<title>`, `<desc>`, slug-prefixed `aria-labelledby`).
- WCAG AA/AAA contrast palette and ZERO external CDN/font/HTTP URLs.
- Built-in geometry verifier (`verify_svg_geometry`) used by the CI test gate.
"""
from __future__ import annotations

import math
import re
import sqlite3
import unicodedata
import xml.etree.ElementTree as ET
from collections import defaultdict, deque
from dataclasses import dataclass
from html import escape as xml_escape
from html import unescape as html_unescape
from typing import Any, Literal

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link, files_of_block

GRID = 4
CARD_W = 224
CARD_H = 72
COL_GAP = 64
ROW_GAP = 84
MARGIN_X = 48
HEADER_H = 80
MARGIN_BOTTOM = 48
MAX_COLS = 3
DEFAULT_MAX_BLOCKS = 12
MAX_CARD_W = 560
SVG_NS = "http://www.w3.org/2000/svg"

_FONT_SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
_FONT_MONO = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"

_DENSITY_PRESETS: dict[str, tuple[int, int, int]] = {
    "compact": (44, 64, 200),
    "normal": (COL_GAP, ROW_GAP, CARD_W),
    "spacious": (96, 112, 256),
}

_VIET_EXTENDED_BASE = frozenset("ĐđƠơƯưĂăÂâÊêÔô")
_NARROW_CHARS = frozenset("iIl1|!.,;:'\"`")
_MEDIUM_NARROW_CHARS = frozenset("fjrt()[]{}/\\-")
_WIDE_ASCII_CHARS = frozenset("MW@%&")

_KIND_STYLE: dict[str, tuple[str, str, str, str]] = {
    # kind -> (card_fill, card_stroke, badge_bg, badge_fg)
    "package": ("#ffffff", "#1d4ed8", "#dbeafe", "#1e3a8a"),
    "directory": ("#ffffff", "#334155", "#e2e8f0", "#0f172a"),
    "community": ("#ffffff", "#6d28d9", "#ede9fe", "#4c1d95"),
    "file": ("#ffffff", "#047857", "#d1fae5", "#065f46"),
    "group": ("#fffbeb", "#b45309", "#fef3c7", "#78350f"),
}


@dataclass(frozen=True)
class _Box:
    block: Block
    x: int
    y: int
    w: int
    h: int
    row: int
    col: int
    impl: str
    title_str: str
    meta_str: str
    font_size: int


def _snap4(val: float) -> int:
    return int(round(val / GRID) * GRID)


def has_vietnamese_extended(text: str) -> bool:
    """Trả True nếu chuỗi chứa ký tự tiếng Việt mở rộng (`U+1E00–U+1EFF`), chữ Việt đặc thù hoặc dấu tổ hợp."""
    for ch in text:
        cp = ord(ch)
        if 0x1E00 <= cp <= 0x1EFF or ch in _VIET_EXTENDED_BASE or unicodedata.combining(ch):
            return True
    return False


def _char_width_factor(ch: str) -> float:
    if unicodedata.combining(ch):
        return 0.08
    cp = ord(ch)
    if ch == " ":
        return 0.30
    if ch in _NARROW_CHARS:
        return 0.38
    if ch in _MEDIUM_NARROW_CHARS:
        return 0.44
    if ch in _WIDE_ASCII_CHARS:
        return 0.90
    if 0x1E00 <= cp <= 0x1EFF:
        return 0.86 if ch.isupper() else 0.68
    if ch in _VIET_EXTENDED_BASE:
        return 0.80 if ch.isupper() else 0.64
    if cp >= 0x2E80:
        return 1.05
    if ch.isupper():
        return 0.72
    return 0.58


def measure_text_width_px(text: str, font_size: float = 13.0, *, bold: bool = False) -> float:
    """Ước lượng bề rộng điểm ảnh tất định cho chữ Latin + tiếng Việt `U+1E00–U+1EFF`."""
    if not text:
        return 0.0
    total = sum(_char_width_factor(ch) for ch in text)
    scale = float(font_size) * (1.08 if bold else 1.0)
    return round(total * scale, 2)


def measure_text_height_px(text: str, font_size: float = 13.0) -> float:
    """Ước lượng chiều cao dòng tính luôn dấu mũ/thanh điệu chồng tầng của `U+1E00–U+1EFF`."""
    factor = 1.36 if has_vietnamese_extended(text) else 1.2
    return round(float(font_size) * factor, 2)


def _slugify(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (raw or "nexgraph").lower()).strip("-")
    return (slug[:32] or "nexgraph").strip("-")


def _truncate(text: str, max_chars: int) -> str:
    cleaned = " ".join(str(text or "").split())
    if len(cleaned) <= max_chars:
        return cleaned
    return cleaned[: max(1, max_chars - 1)].rstrip() + "…"


def _fit_text_to_width(text: str, max_width_px: float, font_size: float, *, bold: bool = False) -> str:
    cleaned = " ".join(str(text or "").split())
    if not cleaned or measure_text_width_px(cleaned, font_size, bold=bold) <= max_width_px:
        return cleaned
    lo, hi = 1, len(cleaned)
    best = cleaned[:1] + "…"
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = cleaned[:mid].rstrip() + "…"
        if measure_text_width_px(candidate, font_size, bold=bold) <= max_width_px:
            best = candidate
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def _resolve_impl(block: Block, conn: sqlite3.Connection | None) -> str:
    kind, _, rest = block.id.partition(":")
    if conn is not None:
        try:
            files = files_of_block(conn, block.id)
        except KeyError:
            files = []
        if files:
            first_file = files[0]
            row = conn.execute(
                "SELECT min(n.dong_bat_dau) FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND n.dong_bat_dau IS NOT NULL",
                (first_file,),
            ).fetchone()
            line = int(row[0]) if row and row[0] else 1
            return f"{first_file}:{line}"
    if kind in ("file", "dir") and rest:
        return f"{rest}:1"
    return f"{block.id}:1"


def _budget_view(view: ArchView, max_blocks: int, lang: str) -> tuple[list[Block], list[Link], int]:
    cap = max(2, min(max_blocks, DEFAULT_MAX_BLOCKS))
    if len(view.blocks) <= cap:
        return list(view.blocks), list(view.links), 0
    keep = list(view.blocks[: cap - 1])
    overflow = list(view.blocks[cap - 1 :])
    ledger_id = f"more:{view.parent[0] if view.parent else ''}"
    ledger_label = f"+{len(overflow)} mục" if lang == "vi" else f"+{len(overflow)} items"
    ledger = Block(
        id=ledger_id,
        label=ledger_label,
        kind="group",
        size=sum(b.size for b in overflow),
        symbols=sum(b.symbols for b in overflow),
        drillable=True,
    )
    overflow_ids = {b.id for b in overflow}
    remapped: dict[tuple[str, str], dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for lnk in view.links:
        s = ledger_id if lnk.source in overflow_ids else lnk.source
        t = ledger_id if lnk.target in overflow_ids else lnk.target
        if s == t:
            continue
        for k, v in lnk.types.items():
            remapped[(s, t)][k] += v
        if not lnk.types:
            remapped[(s, t)]["LINKS"] += lnk.count
    merged_links = [
        Link(s, t, sum(ts.values()), dict(sorted(ts.items())))
        for (s, t), ts in sorted(remapped.items(), key=lambda kv: (-sum(kv[1].values()), kv[0][0], kv[0][1]))
    ]
    return [*keep, ledger], merged_links, len(overflow)


def _assign_layers(blocks: list[Block], links: list[Link]) -> list[list[Block]]:
    """Deterministic topological layering with clean cycle breaking and max `MAX_COLS` per row."""
    if not blocks:
        return []
    ids = [b.id for b in blocks]
    by_id = {b.id: b for b in blocks}
    order_idx = {bid: i for i, bid in enumerate(ids)}

    indeg: dict[str, int] = dict.fromkeys(ids, 0)
    outgoing: dict[str, list[str]] = {bid: [] for bid in ids}
    # Keep DAG edges (skip back-edges that would form a cycle in order of link count DESC)
    seen_adj: dict[str, set[str]] = {bid: set() for bid in ids}

    def _can_reach(start: str, target: str) -> bool:
        visited: set[str] = set()
        q = deque([start])
        while q:
            cur = q.popleft()
            if cur == target:
                return True
            if cur in visited:
                continue
            visited.add(cur)
            q.extend(seen_adj[cur])
        return False

    for lnk in sorted(links, key=lambda l: (-l.count, order_idx.get(l.source, 0), order_idx.get(l.target, 0))):
        if lnk.source not in by_id or lnk.target not in by_id or lnk.source == lnk.target:
            continue
        if lnk.target in seen_adj[lnk.source] or _can_reach(lnk.target, lnk.source):
            continue
        seen_adj[lnk.source].add(lnk.target)
        outgoing[lnk.source].append(lnk.target)
        indeg[lnk.target] += 1

    layer_of: dict[str, int] = dict.fromkeys(ids, 0)
    queue = deque(sorted((bid for bid in ids if indeg[bid] == 0), key=lambda x: order_idx[x]))
    while queue:
        u = queue.popleft()
        for v in sorted(outgoing[u], key=lambda x: order_idx[x]):
            layer_of[v] = max(layer_of[v], layer_of[u] + 1)
            indeg[v] -= 1
            if indeg[v] == 0:
                queue.append(v)

    grouped: dict[int, list[Block]] = defaultdict(list)
    for b in blocks:
        grouped[layer_of[b.id]].append(b)

    rows: list[list[Block]] = []
    for lyr in sorted(grouped):
        row_blocks = sorted(grouped[lyr], key=lambda b: order_idx[b.id])
        for i in range(0, len(row_blocks), MAX_COLS):
            rows.append(row_blocks[i : i + MAX_COLS])
    return rows


def _layout_boxes(
    rows: list[list[Block]],
    conn: sqlite3.Connection | None,
    *,
    lang: str = "vi",
    density: str = "normal",
    direction: str = "TD",
    font_size: int = 13,
    label_limit: int = 36,
    impl_overrides: dict[str, str] | None = None,
) -> tuple[dict[str, _Box], int, int]:
    col_gap, row_gap, min_card_w = _DENSITY_PRESETS.get(density, _DENSITY_PRESETS["normal"])
    safe_font = max(10, min(20, int(font_size)))
    safe_limit = max(4, min(80, int(label_limit)))
    card_h = _snap4(max(CARD_H, 40 + safe_font + 24))
    meta_font = max(9, safe_font - 2)

    prepared: list[list[tuple[Block, str, str, int, str]]] = []
    for row_blocks in rows:
        row_items: list[tuple[Block, str, str, int, str]] = []
        for block in row_blocks:
            title_str = _truncate(block.label, safe_limit)
            meta_str = (
                f"{block.size} tệp · {block.symbols} ký hiệu"
                if lang == "vi"
                else f"{block.size} files · {block.symbols} symbols"
            )
            meta_str = _truncate(meta_str, 40)
            needed_title = measure_text_width_px(title_str, float(safe_font), bold=True)
            needed_meta = measure_text_width_px(meta_str, float(meta_font), bold=False)
            card_w = _snap4(min(MAX_CARD_W, max(min_card_w, math.ceil(needed_title) + 28, math.ceil(needed_meta) + 28)))
            title_str = _fit_text_to_width(title_str, float(card_w - 24), float(safe_font), bold=True)
            impl = (impl_overrides or {}).get(block.id) or _resolve_impl(block, conn)
            row_items.append((block, title_str, meta_str, card_w, impl))
        prepared.append(row_items)

    boxes: dict[str, _Box] = {}
    if direction == "LR":
        col_widths = [max((item[3] for item in col_items), default=min_card_w) for col_items in prepared]
        max_rows_in_col = max((len(c) for c in prepared), default=1)
        content_w = sum(col_widths) + max(0, len(col_widths) - 1) * col_gap
        content_h = max_rows_in_col * card_h + max(0, max_rows_in_col - 1) * row_gap
        canvas_w = _snap4(max(640, content_w + 2 * MARGIN_X))
        canvas_h = _snap4(max(240, HEADER_H + content_h + MARGIN_BOTTOM))
        cur_x = MARGIN_X
        for c_idx, col_items in enumerate(prepared):
            col_w = col_widths[c_idx]
            for r_idx, (block, title_str, meta_str, card_w, impl) in enumerate(col_items):
                x = _snap4(cur_x + (col_w - card_w) / 2)
                y = _snap4(HEADER_H + r_idx * (card_h + row_gap))
                boxes[block.id] = _Box(block, x, y, card_w, card_h, r_idx, c_idx, impl, title_str, meta_str, safe_font)
            cur_x = _snap4(cur_x + col_w + col_gap)
        return boxes, canvas_w, canvas_h

    row_widths = [
        sum(item[3] for item in r_items) + max(0, len(r_items) - 1) * col_gap
        for r_items in prepared
    ]
    max_row_w = max(row_widths, default=min_card_w)
    canvas_w = _snap4(max(640, max_row_w + 2 * MARGIN_X))
    canvas_h = _snap4(max(240, HEADER_H + len(prepared) * card_h + max(0, len(prepared) - 1) * row_gap + MARGIN_BOTTOM))

    for r_idx, row_items in enumerate(prepared):
        row_w = row_widths[r_idx]
        cur_x = _snap4((canvas_w - row_w) / 2)
        y = _snap4(HEADER_H + r_idx * (card_h + row_gap))
        for c_idx, (block, title_str, meta_str, card_w, impl) in enumerate(row_items):
            x = _snap4(cur_x)
            boxes[block.id] = _Box(block, x, y, card_w, card_h, r_idx, c_idx, impl, title_str, meta_str, safe_font)
            cur_x = _snap4(cur_x + card_w + col_gap)
    return boxes, canvas_w, canvas_h


def _boxes_overlap(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> bool:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    return not (ax1 + aw <= bx1 or bx1 + bw <= ax1 or ay1 + ah <= by1 or by1 + bh <= ay1)


def _route_edge(
    src: _Box,
    dst: _Box,
    edge_idx: int,
    block_rects: list[tuple[int, int, int, int]],
    used_pills: list[tuple[int, int, int, int]],
    *,
    direction: str = "TD",
) -> tuple[str, tuple[int, int, int, int] | None, bool]:
    """Compute an orthogonal 4px-grid path and optional non-overlapping pill box inside the gutter."""
    offset = ((edge_idx % 5) - 2) * 8
    if direction == "LR":
        is_reverse = src.col > dst.col
        if src.col == dst.col:
            sy = _snap4(src.y + src.h / 2 + offset)
            dy = _snap4(dst.y + dst.h / 2 + offset)
            corridor_x = _snap4(src.x - 20 - (edge_idx % 3) * 12)
            sx = src.x
            dx = dst.x
            path_d = f"M {sx} {sy} L {corridor_x} {sy} L {corridor_x} {dy} L {dx} {dy}"
            pill_cx, pill_cy = corridor_x, _snap4((sy + dy) / 2)
        elif not is_reverse:
            sy = _snap4(src.y + src.h / 2 + offset)
            dy = _snap4(dst.y + dst.h / 2 + offset)
            sx = src.x + src.w
            dx = dst.x
            mid_x = _snap4(sx + 16 + (edge_idx % 4) * 12)
            path_d = f"M {sx} {sy} L {mid_x} {sy} L {mid_x} {dy} L {dx} {dy}"
            pill_cx, pill_cy = mid_x, _snap4((sy + dy) / 2)
        else:
            sy = _snap4(src.y + src.h / 2 + offset)
            dy = _snap4(dst.y + dst.h / 2 + offset)
            sx = src.x
            dx = dst.x + dst.w
            mid_x = _snap4(src.x - 24 - (edge_idx % 4) * 12)
            path_d = f"M {sx} {sy} L {mid_x} {sy} L {mid_x} {dy} L {dx} {dy}"
            pill_cx, pill_cy = mid_x, _snap4((sy + dy) / 2)
    else:
        is_reverse = src.row > dst.row
        if src.row == dst.row:
            sx = _snap4(src.x + src.w / 2 + offset)
            dx = _snap4(dst.x + dst.w / 2 + offset)
            corridor_y = _snap4(src.y - 20 - (edge_idx % 3) * 12)
            sy = src.y
            dy = dst.y
            path_d = f"M {sx} {sy} L {sx} {corridor_y} L {dx} {corridor_y} L {dx} {dy}"
            pill_cx, pill_cy = _snap4((sx + dx) / 2), corridor_y
        elif not is_reverse:
            sx = _snap4(src.x + src.w / 2 + offset)
            dx = _snap4(dst.x + dst.w / 2 + offset)
            sy = src.y + src.h
            dy = dst.y
            gutter_top = src.y + src.h + 16
            mid_y = _snap4(gutter_top + (edge_idx % 4) * 12)
            path_d = f"M {sx} {sy} L {sx} {mid_y} L {dx} {mid_y} L {dx} {dy}"
            pill_cx, pill_cy = _snap4((sx + dx) / 2), mid_y
        else:
            sx = _snap4(src.x + src.w / 2 + offset)
            dx = _snap4(dst.x + dst.w / 2 + offset)
            sy = src.y
            dy = dst.y + dst.h
            mid_y = _snap4(src.y - 24 - (edge_idx % 4) * 12)
            path_d = f"M {sx} {sy} L {sx} {mid_y} L {dx} {mid_y} L {dx} {dy}"
            pill_cx, pill_cy = _snap4((sx + dx) / 2), mid_y

    pw, ph = 32, 16
    px = _snap4(pill_cx - pw / 2)
    py = _snap4(pill_cy - ph / 2)
    pill_rect = (px, py, pw, ph)
    if any(_boxes_overlap(pill_rect, r) for r in block_rects) or any(_boxes_overlap(pill_rect, r) for r in used_pills):
        return path_d, None, is_reverse
    used_pills.append(pill_rect)
    return path_d, pill_rect, is_reverse


def render_deterministic_svg(
    view: ArchView,
    project_name: str,
    *,
    conn: sqlite3.Connection | None = None,
    lang: str = "vi",
    max_blocks: int = DEFAULT_MAX_BLOCKS,
    density: Literal["compact", "normal", "spacious"] = "normal",
    direction: Literal["TD", "LR"] = "TD",
    font_size: int = 13,
    label_limit: int = 36,
    impl_overrides: dict[str, str] | None = None,
) -> str:
    """Render a deterministic, WCAG-compliant, zero-CDN architecture SVG from `ArchView`."""
    blocks, links, overflow_count = _budget_view(view, max_blocks, lang)
    rows = _assign_layers(blocks, links)
    boxes, width, height = _layout_boxes(
        rows,
        conn,
        lang=lang,
        density=density,
        direction=direction,
        font_size=font_size,
        label_limit=label_limit,
        impl_overrides=impl_overrides,
    )

    slug = _slugify(project_name)
    title_id = f"{slug}-title"
    desc_id = f"{slug}-desc"
    arrow_id = f"{slug}-arrow"
    arrow_rev_id = f"{slug}-arrow-rev"

    title_text = (
        f"Kiến trúc {project_name}" if lang == "vi" else f"{project_name} Architecture"
    )
    desc_text = (
        f"Sơ đồ kiến trúc tất định gồm {len(blocks)} khối và {len(links)} liên kết"
        + (f" (+{overflow_count} mục gộp)" if overflow_count else "")
        if lang == "vi"
        else f"Deterministic architecture diagram with {len(blocks)} blocks and {len(links)} links"
        + (f" (+{overflow_count} collapsed)" if overflow_count else "")
    )
    subtitle = (
        f"{len(blocks)} khối · {len(links)} liên kết"
        + (f" · commit {view.commit_sha[:8]}" if view.commit_sha else "")
        if lang == "vi"
        else f"{len(blocks)} blocks · {len(links)} links"
        + (f" · commit {view.commit_sha[:8]}" if view.commit_sha else "")
    )

    out: list[str] = [
        f'<svg xmlns="{SVG_NS}" role="img" aria-labelledby="{title_id} {desc_id}" '
        f'viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f"  <title id=\"{title_id}\">{xml_escape(title_text)}</title>",
        f"  <desc id=\"{desc_id}\">{xml_escape(desc_text)}</desc>",
        "  <defs>",
        f'    <marker id="{arrow_id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
        '      <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569"/>',
        "    </marker>",
        f'    <marker id="{arrow_rev_id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
        '      <path d="M 0 1 L 10 5 L 0 9 z" fill="#b45309"/>',
        "    </marker>",
        "  </defs>",
        f'  <rect x="0" y="0" width="{width}" height="{height}" fill="#f8fafc"/>',
        '  <g class="ng-header">',
        f'    <text x="{MARGIN_X}" y="32" font-family="{_FONT_SANS}" font-size="16" font-weight="700" fill="#0f172a">{xml_escape(_truncate(title_text, 64))}</text>',
        f'    <text x="{MARGIN_X}" y="52" font-family="{_FONT_SANS}" font-size="12" fill="#334155">{xml_escape(subtitle)}</text>',
        "  </g>",
    ]

    block_rects = [(b.x, b.y, b.w, b.h) for b in boxes.values()]
    used_pills: list[tuple[int, int, int, int]] = []

    out.append('  <g class="ng-edges">')
    ordered_links = sorted(links, key=lambda l: (-l.count, l.source, l.target))
    for idx, lnk in enumerate(ordered_links):
        src = boxes.get(lnk.source)
        dst = boxes.get(lnk.target)
        if src is None or dst is None or src.block.id == dst.block.id:
            continue
        path_d, pill_rect, is_rev = _route_edge(src, dst, idx, block_rects, used_pills, direction=direction)
        stroke = "#b45309" if is_rev else "#475569"
        dash = ' stroke-dasharray="4 4"' if is_rev else ""
        marker = arrow_rev_id if is_rev else arrow_id
        out.append(
            f'    <path class="ng-edge" data-from="{xml_escape(lnk.source)}" data-to="{xml_escape(lnk.target)}" '
            f'd="{path_d}" fill="none" stroke="{stroke}" stroke-width="1.5"{dash} marker-end="url(#{marker})"/>'
        )
        if pill_rect is not None:
            px, py, pw, ph = pill_rect
            out.append(
                f'    <g class="ng-edge-pill">'
                f'<rect x="{px}" y="{py}" width="{pw}" height="{ph}" rx="4" fill="#ffffff" stroke="{stroke}" stroke-width="1"/>'
                f'<text x="{px + pw // 2}" y="{py + 12}" text-anchor="middle" font-family="{_FONT_MONO}" font-size="10" fill="#0f172a">{lnk.count}</text>'
                f"</g>"
            )
    out.append("  </g>")

    out.append('  <g class="ng-blocks">')
    for box in boxes.values():
        b = box.block
        fill, stroke, badge_bg, badge_fg = _KIND_STYLE.get(b.kind, _KIND_STYLE["directory"])
        dash = ' stroke-dasharray="4 4"' if b.kind == "group" else ""
        badge_text = b.kind[:9].upper()
        badge_w = _snap4(max(44, len(badge_text) * 6 + 12))
        badge_x = _snap4(box.x + box.w - badge_w - 8)
        badge_y = _snap4(box.y + 8)
        title_y = _snap4(box.y + 28 + box.font_size)
        meta_y = _snap4(box.y + box.h - 14)
        meta_font = max(9, box.font_size - 2)
        out.append(
            f'    <g class="ng-block" data-node-id="{xml_escape(b.id)}" data-kind="{xml_escape(b.kind)}" data-impl="{xml_escape(box.impl)}">'
        )
        out.append(
            f'      <rect class="ng-block-rect" x="{box.x}" y="{box.y}" width="{box.w}" height="{box.h}" rx="8" '
            f'fill="{fill}" stroke="{stroke}" stroke-width="1.5"{dash}/>'
        )
        out.append(
            f'      <rect x="{badge_x}" y="{badge_y}" width="{badge_w}" height="16" rx="4" fill="{badge_bg}"/>'
        )
        out.append(
            f'      <text x="{badge_x + badge_w // 2}" y="{badge_y + 12}" text-anchor="middle" '
            f'font-family="{_FONT_MONO}" font-size="9" font-weight="600" fill="{badge_fg}">{xml_escape(badge_text)}</text>'
        )
        out.append(
            f'      <text class="ng-block-title" x="{box.x + 12}" y="{title_y}" font-family="{_FONT_SANS}" font-size="{box.font_size}" font-weight="600" fill="#0f172a">{xml_escape(box.title_str)}</text>'
        )
        out.append(
            f'      <text class="ng-block-meta" x="{box.x + 12}" y="{meta_y}" font-family="{_FONT_SANS}" font-size="{meta_font}" fill="#334155">{xml_escape(box.meta_str)}</text>'
        )
        out.append("    </g>")
    out.append("  </g>")
    out.append("</svg>\n")
    return "\n".join(out)


def _check_block_text_fit(
    txt: ET.Element,
    nid: str,
    bx: int,
    by: int,
    bw: int,
    bh: int,
    errors: list[str],
    clipped_labels: list[dict[str, Any]],
) -> None:
    tx = int(float(txt.attrib["x"]))
    ty = int(float(txt.attrib["y"]))
    if not (bx <= tx <= bx + bw and by <= ty <= by + bh):
        errors.append(f"Text {(txt.text or '')!r} outside block {nid!r} bounds")
        return
    if txt.attrib.get("text-anchor") == "middle":
        return
    content = (txt.text or "").strip()
    if not content:
        return
    fsize = float(txt.attrib.get("font-size", "13"))
    is_bold = str(txt.attrib.get("font-weight", "")) in ("600", "700", "bold")
    est_w = measure_text_width_px(content, fsize, bold=is_bold)
    est_h = measure_text_height_px(content, fsize)
    avail_w = float((bx + bw) - tx - 4)
    if est_w > avail_w or ty - est_h * 0.85 < by or ty + fsize * 0.25 > by + bh:
        msg = f"Label {content!r} overflows block {nid!r} bounds (est_w={est_w:.1f} > avail={avail_w:.1f})"
        errors.append(msg)
        clipped_labels.append({
            "node_id": nid,
            "label": content,
            "bounds": {"x": bx, "y": by, "width": bw, "height": bh},
            "estimated_width": est_w,
            "available_width": avail_w,
            "vietnamese_extended": has_vietnamese_extended(content),
        })


def _verify_svg_blocks(
    root: ET.Element,
    errors: list[str],
    clipped_labels: list[dict[str, Any]] | None = None,
    overlapping_pairs: list[dict[str, Any]] | None = None,
) -> list[tuple[str, tuple[int, int, int, int]]]:
    block_rects: list[tuple[str, tuple[int, int, int, int]]] = []
    clip_sink = clipped_labels if clipped_labels is not None else []
    for g in root.iter():
        if not (g.tag.endswith("g") and g.attrib.get("class") == "ng-block"):
            continue
        nid = g.attrib.get("data-node-id", "")
        impl = g.attrib.get("data-impl", "")
        if not nid or not impl or ":" not in impl:
            errors.append(f"Block missing data-node-id or data-impl: {nid!r}")
        rect_el = next((c for c in g if c.tag.endswith("rect") and c.attrib.get("class") == "ng-block-rect"), None)
        if rect_el is None:
            errors.append(f"Block {nid!r} missing .ng-block-rect")
            continue
        bx, by = int(float(rect_el.attrib["x"])), int(float(rect_el.attrib["y"]))
        bw, bh = int(float(rect_el.attrib["width"])), int(float(rect_el.attrib["height"]))
        if any(v % GRID != 0 for v in (bx, by, bw, bh)):
            errors.append(f"Block {nid!r} not aligned to 4px grid: {(bx, by, bw, bh)}")
        block_rects.append((nid, (bx, by, bw, bh)))
        for txt in (c for c in g if c.tag.endswith("text")):
            _check_block_text_fit(txt, nid, bx, by, bw, bh, errors, clip_sink)
    for i in range(len(block_rects)):
        for j in range(i + 1, len(block_rects)):
            if _boxes_overlap(block_rects[i][1], block_rects[j][1]):
                errors.append(f"Block overlap between {block_rects[i][0]!r} and {block_rects[j][0]!r}")
                if overlapping_pairs is not None:
                    ax, ay, aw, ah = block_rects[i][1]
                    overlapping_pairs.append({
                        "a": block_rects[i][0],
                        "b": block_rects[j][0],
                        "bounds": {"x": ax, "y": ay, "width": aw, "height": ah},
                    })
    return block_rects


def _verify_svg_pills(
    root: ET.Element,
    block_rects: list[tuple[str, tuple[int, int, int, int]]],
    errors: list[str],
    overlapping_pairs: list[dict[str, Any]] | None = None,
) -> None:
    pill_rects: list[tuple[int, int, int, int]] = []
    for g in root.iter():
        if not (g.tag.endswith("g") and g.attrib.get("class") == "ng-edge-pill"):
            continue
        r = next((c for c in g if c.tag.endswith("rect")), None)
        if r is None:
            continue
        pr = (
            int(float(r.attrib["x"])),
            int(float(r.attrib["y"])),
            int(float(r.attrib["width"])),
            int(float(r.attrib["height"])),
        )
        for nid, brect in block_rects:
            if _boxes_overlap(pr, brect):
                errors.append(f"Edge pill {pr} overlaps block {nid!r}")
                if overlapping_pairs is not None:
                    overlapping_pairs.append({
                        "a": f"pill:{pr}",
                        "b": nid,
                        "bounds": {"x": pr[0], "y": pr[1], "width": pr[2], "height": pr[3]},
                    })
        for prev in pill_rects:
            if _boxes_overlap(pr, prev):
                errors.append(f"Edge pill {pr} overlaps edge pill {prev}")
                if overlapping_pairs is not None:
                    overlapping_pairs.append({
                        "a": f"pill:{pr}",
                        "b": f"pill:{prev}",
                        "bounds": {"x": pr[0], "y": pr[1], "width": pr[2], "height": pr[3]},
                    })
        pill_rects.append(pr)


_EXTERNAL_URL_SCAN_RE = re.compile(
    r"https?://|@import\b|url\(\s*['\"]?https?://|(?:javascript|vbscript)\s*:|data\s*:\s*text/html"
    r"|<\s*/?\s*(?:script|iframe|object|embed)\b"
    r"|<\s*template\b[^>]*\bshadowroot(?:mode)?\b"
    r"|\bon[a-z0-9_-]+\s*=",
    re.IGNORECASE,
)
_XML_DOCTYPE_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b", re.IGNORECASE)
_SVG_DIM_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$")


def _scan_svg_external_or_unsafe(svg_text: str) -> list[str]:
    """Quét URL ngoài, Light-DOM `<template shadowrootmode>` và inline XSS cả trên bản gốc lẫn bản giải mã entity."""
    hits: list[str] = []
    seen: set[str] = set()
    raw_stripped = svg_text.replace(f'xmlns="{SVG_NS}"', "")
    once = html_unescape(svg_text).replace(f'xmlns="{SVG_NS}"', "")
    twice = html_unescape(once).replace(f'xmlns="{SVG_NS}"', "")
    candidates = [raw_stripped]
    if once != raw_stripped:
        candidates.append(once)
    if twice != once:
        candidates.append(twice)
    for sample in candidates:
        for m in _EXTERNAL_URL_SCAN_RE.finditer(sample):
            tok = m.group(0)
            if tok not in seen:
                seen.add(tok)
                hits.append(tok)
    return hits


def _parse_svg_dimension(raw: str | None, axis: str, errors: list[str]) -> int:
    if raw is None or not raw.strip():
        errors.append(f"invalid_svg_dimensions: missing {axis}")
        return 0
    cleaned = raw.strip()
    if cleaned.lower().endswith("px"):
        cleaned = cleaned[:-2].strip()
    if not _SVG_DIM_RE.fullmatch(cleaned):
        errors.append(f"invalid_svg_dimensions: {axis}={raw!r}")
        return 0
    val = float(cleaned)
    if not math.isfinite(val) or val <= 0:
        errors.append(f"invalid_svg_dimensions: non-positive {axis}={raw!r}")
        return 0
    return int(round(val))


def inspect_svg_geometry(svg_text: str) -> dict[str, Any]:
    """Đo hình học SVG chi tiết cho cổng chất lượng I04 và kiểm thử CI."""
    errors: list[str] = []
    clipped_labels: list[dict[str, Any]] = []
    overlapping_pairs: list[dict[str, Any]] = []
    external_urls = _scan_svg_external_or_unsafe(svg_text)

    if external_urls:
        errors.append("SVG contains external URL, @import, shadowrootmode template, script, or unsafe handler")

    if _XML_DOCTYPE_RE.search(svg_text):
        return {
            "errors": [*errors, "SVG contains forbidden DOCTYPE/ENTITY declaration"],
            "block_count": 0,
            "overlapping_pairs": overlapping_pairs,
            "clipped_labels": clipped_labels,
            "external_urls": external_urls,
            "width": 0,
            "height": 0,
        }

    try:
        root = ET.fromstring(svg_text)
    except ET.ParseError as exc:
        return {
            "errors": [*errors, f"Invalid XML: {exc}"],
            "block_count": 0,
            "overlapping_pairs": overlapping_pairs,
            "clipped_labels": clipped_labels,
            "external_urls": external_urls,
            "width": 0,
            "height": 0,
        }

    if not root.tag.endswith("svg"):
        errors.append("Root element is not <svg>")
    if root.attrib.get("role") != "img":
        errors.append("Root <svg> missing role='img'")

    aria_ids = (root.attrib.get("aria-labelledby") or "").split()
    ids_present = {el.attrib["id"] for el in root.iter() if "id" in el.attrib}
    if len(aria_ids) < 2 or not all(aid in ids_present for aid in aria_ids):
        errors.append("Root aria-labelledby must reference existing <title> and <desc> IDs")

    has_title = any(el.tag.endswith("title") and (el.text or "").strip() for el in root)
    has_desc = any(el.tag.endswith("desc") and (el.text or "").strip() for el in root)
    if not has_title or not has_desc:
        errors.append("Missing non-empty <title> or <desc> element")

    block_rects = _verify_svg_blocks(root, errors, clipped_labels, overlapping_pairs)
    _verify_svg_pills(root, block_rects, errors, overlapping_pairs)

    svg_w = _parse_svg_dimension(root.attrib.get("width"), "width", errors)
    svg_h = _parse_svg_dimension(root.attrib.get("height"), "height", errors)

    return {
        "errors": errors,
        "block_count": len(block_rects),
        "overlapping_pairs": overlapping_pairs,
        "clipped_labels": clipped_labels,
        "external_urls": external_urls,
        "width": svg_w,
        "height": svg_h,
    }


def verify_svg_geometry(svg_text: str) -> list[str]:
    """Offline CI verification gate for deterministic SVG exports (a11y, 0 external URLs, 4px grid, 0 overlaps)."""
    return list(inspect_svg_geometry(svg_text)["errors"])
