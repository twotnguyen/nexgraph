"""Deterministic Mermaid (`flowchart TD`) architecture compiler (W3.3).

Clean-room emitter from `analysis/arch/builder.py::ArchView`:
- Strictly alphanumeric node IDs (`n0`, `n1`, ...).
- Escapes all Mermaid meta-characters and strips HTML/script constructs so output
  parses cleanly under Mermaid `securityLevel: 'strict'`.
- Emits both raw `.mmd` and a compact Markdown twin.
"""
from __future__ import annotations

import re

from nexgraph_engine.analysis.arch.builder import ArchView, Block

_UNSAFE_CHARS_RE = re.compile(r'["`<>{}\[\]()#;|&\\\r\n\t]+')
_HTML_TAG_RE = re.compile(r"<[^>]*>")
_KIND_CLASS = {
    "package": "pkg",
    "directory": "dir",
    "community": "com",
    "file": "file",
    "group": "grp",
}


def _safe_label(raw: str, max_len: int = 48) -> str:
    text = _HTML_TAG_RE.sub("", str(raw or ""))
    text = _UNSAFE_CHARS_RE.sub(" ", text)
    text = " ".join(text.split()).strip()
    if not text:
        return "block"
    if len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


def _block_caption(block: Block, lang: str) -> str:
    label = _safe_label(block.label, 38)
    if lang == "vi":
        return f"{label} · {block.size} tệp · {block.symbols} ký hiệu"
    f_unit = "file" if block.size == 1 else "files"
    s_unit = "symbol" if block.symbols == 1 else "symbols"
    return f"{label} · {block.size} {f_unit} · {block.symbols} {s_unit}"


def _edge_caption(count: int, types: dict[str, int]) -> str:
    if not types:
        return str(count)
    parts = [f"{v} {_safe_label(k, 16)}" for k, v in sorted(types.items(), key=lambda kv: (-kv[1], kv[0]))[:2]]
    return ", ".join(parts)


def render_mermaid_arch(view: ArchView, project_name: str, *, lang: str = "vi") -> str:
    """Render a deterministic, strict-mode-safe Mermaid `flowchart TD` diagram from `ArchView`."""
    title = _safe_label(project_name, 60)
    lines: list[str] = [
        f"%% NexGraph deterministic architecture: {title}",
    ]
    if view.commit_sha:
        lines.append(f"%% commit: {view.commit_sha}")
    lines.extend([
        "flowchart TD",
        "    classDef pkg fill:#dbeafe,stroke:#1d4ed8,color:#0f172a,stroke-width:2px",
        "    classDef dir fill:#f1f5f9,stroke:#334155,color:#0f172a,stroke-width:1.5px",
        "    classDef com fill:#ede9fe,stroke:#6d28d9,color:#0f172a,stroke-width:1.5px",
        "    classDef file fill:#ecfdf5,stroke:#047857,color:#0f172a,stroke-width:1px",
        "    classDef grp fill:#fef3c7,stroke:#b45309,color:#0f172a,stroke-dasharray:4 4",
    ])

    ordered_blocks = list(view.blocks)
    id_map: dict[str, str] = {}
    if not ordered_blocks:
        empty_msg = "Chưa có khối kiến trúc" if lang == "vi" else "No architecture blocks"
        lines.append(f'    n0["{empty_msg}"]:::grp')
        return "\n".join(lines) + "\n"

    for idx, block in enumerate(ordered_blocks):
        mid = f"n{idx}"
        id_map[block.id] = mid
        cls = _KIND_CLASS.get(block.kind, "dir")
        caption = _block_caption(block, lang)
        lines.append(f'    {mid}["{caption}"]:::{cls}')

    ordered_links = sorted(view.links, key=lambda l: (-l.count, l.source, l.target))
    for link in ordered_links:
        src = id_map.get(link.source)
        dst = id_map.get(link.target)
        if not src or not dst or src == dst:
            continue
        lbl = _edge_caption(link.count, link.types)
        lines.append(f'    {src} -->|"{lbl}"| {dst}')

    return "\n".join(lines) + "\n"


def render_mermaid_markdown(view: ArchView, project_name: str, *, lang: str = "vi") -> str:
    """Compact Markdown twin pairing the `.mmd` block with a structured summary table."""
    mmd = render_mermaid_arch(view, project_name, lang=lang).rstrip("\n")
    title = _safe_label(project_name, 80)
    if lang == "vi":
        heading = f"# Sơ đồ kiến trúc — {title}"
        col_hdr = "| Khối | Loại | Số tệp | Ký hiệu |"
    else:
        heading = f"# Architecture Diagram — {title}"
        col_hdr = "| Block | Kind | Files | Symbols |"
    rows = [
        f"| `{_safe_label(b.label, 48)}` | {b.kind} | {b.size} | {b.symbols} |"
        for b in view.blocks
    ]
    parts = [
        heading,
        "",
        "```mermaid",
        mmd,
        "```",
        "",
        col_hdr,
        "|---|---|---:|---:|",
        *rows,
    ]
    return "\n".join(parts) + "\n"
