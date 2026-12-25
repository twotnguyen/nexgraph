"""Deterministic Mermaid (`flowchart TD`) architecture compiler (W3.3).

Clean-room emitter from `analysis/arch/builder.py::ArchView`:
- Strictly alphanumeric node IDs (`n0`, `n1`, ...).
- Escapes all Mermaid meta-characters and strips HTML/script constructs so output
  parses cleanly under Mermaid `securityLevel: 'strict'`.
- Emits both raw `.mmd` and a compact Markdown twin.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from nexgraph_engine.analysis.arch.builder import ArchView, Block

MAX_MERMAID_EDGES = 500
MAX_MERMAID_SOURCE_LENGTH = 50_000

_UNSAFE_CHARS_RE = re.compile(r'["`<>{}\[\]()#;|&\\\r\n\t]+')
_HTML_TAG_RE = re.compile(r"<[^>]*>")
_LINE_COL_RE = re.compile(r"(?:on\s+line\s+|at\s+line\s+|line\s+)(\d+)(?:\s*(?:,?\s*col(?:umn)?\s*|:)\s*(\d+))?", re.I)
_COLON_LINE_COL_RE = re.compile(r"\b(\d+):(\d+)\b")
_EDGE_OP_RE = re.compile(r"(?:<-->|<<-->>|-->|-\.->|==>|->>|-->>|---|--x|--o|\.\.>|<\|\-\-|\*\-\-|o\-\-|\.\.\|>)")
_FORBIDDEN_DIAGRAM_RE = re.compile(
    r"(?:<\s*/?\s*(?:script|iframe)\b|\bon[a-z0-9_-]+\s*=|(?:javascript|vbscript)\s*:|data\s*:\s*text/html|https?://)",
    re.I,
)
_CLICK_RE = re.compile(r"^\s*click\s+([^\s]+)(?:\s+(.*))?$", re.I)
_MERMAID_HEADER_RE = re.compile(
    r"^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|architecture-beta|packet-beta|kanban)\b",
    re.I,
)
_NODE_ID_RE = re.compile(r"^[A-Za-z0-9_.:/-]{1,256}$")
_KIND_CLASS = {
    "package": "pkg",
    "directory": "dir",
    "community": "com",
    "file": "file",
    "group": "grp",
}


@dataclass(frozen=True)
class MermaidValidationResult:
    valid: bool
    short_message: str | None
    line: int | None
    column: int | None
    edge_count: int
    node_ids: tuple[str, ...]
    allowed_location: str | None = None


def format_mermaid_error_one_line(error: object, *, line: int | None = None, column: int | None = None) -> tuple[str, int | None, int | None]:
    """Chuẩn hoá thông báo lỗi Mermaid thành đúng 1 dòng có vị trí dòng/cột (không trả HTML thô)."""
    raw = str(error or "Lỗi cú pháp sơ đồ Mermaid")
    stripped = _HTML_TAG_RE.sub("", raw)
    one_line = " ".join(stripped.split()).strip() or "Lỗi cú pháp sơ đồ Mermaid"
    if line is None:
        m = _LINE_COL_RE.search(one_line)
        if m:
            line = int(m.group(1))
            if m.group(2):
                column = int(m.group(2))
        else:
            mc = _COLON_LINE_COL_RE.search(one_line)
            if mc:
                line = int(mc.group(1))
                column = int(mc.group(2))
    if line is not None:
        loc_tag = f"{line}:{column}" if column is not None else f"{line}:1"
        if loc_tag not in one_line and (column is not None or not re.search(rf"\bline\s+{line}\b", one_line, re.I)):
            one_line = f"{one_line} ({loc_tag})"
    if len(one_line) > 220:
        one_line = one_line[:219].rstrip() + "…"
    return one_line, line, column


def validate_mermaid_diagram(
    source: str,
    *,
    allowed_node_ids: set[str] | frozenset[str] | None = None,
    max_edges: int = MAX_MERMAID_EDGES,
    max_source_length: int = MAX_MERMAID_SOURCE_LENGTH,
) -> MermaidValidationResult:
    """Kiểm tra cú pháp cơ bản, giới hạn biên và liên kết theo ID cho sơ đồ Mermaid (không HTML thô)."""
    if not isinstance(source, str) or not source.strip():
        msg, ln, col = format_mermaid_error_one_line("Sơ đồ Mermaid rỗng", line=1, column=1)
        return MermaidValidationResult(False, msg, ln, col, 0, (), "line 1:1")
    if len(source) > max_source_length:
        msg, ln, col = format_mermaid_error_one_line(
            f"Nguồn sơ đồ vượt giới hạn {max_source_length} ký tự ({len(source)})",
            line=1,
            column=1,
        )
        return MermaidValidationResult(False, msg, ln, col, 0, (), "line 1:1")

    lines = source.splitlines()
    edge_count = 0
    seen_ids: list[str] = []
    seen_id_set: set[str] = set()
    header_found = False

    for idx, raw_line in enumerate(lines, start=1):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("%%"):
            continue
        if _FORBIDDEN_DIAGRAM_RE.search(raw_line):
            msg, ln, col = format_mermaid_error_one_line(
                "Nội dung sơ đồ chứa thẻ hoặc URL ngoài không được phép",
                line=idx,
                column=1,
            )
            return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), f"line {idx}:1")
        if not header_found:
            if not _MERMAID_HEADER_RE.match(stripped):
                msg, ln, col = format_mermaid_error_one_line(
                    "Thiếu khai báo loại sơ đồ Mermaid hợp lệ",
                    line=idx,
                    column=1,
                )
                return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), f"line {idx}:1")
            header_found = True
            continue

        click_match = _CLICK_RE.match(raw_line)
        if click_match:
            target_id = click_match.group(1).strip('"\'')
            rest = (click_match.group(2) or "").strip()
            if not _NODE_ID_RE.match(target_id) or (allowed_node_ids is not None and target_id not in allowed_node_ids):
                msg, ln, col = format_mermaid_error_one_line(
                    f"Liên kết click trỏ tới node_id không nằm trong danh sách cho phép: {target_id}",
                    line=idx,
                    column=1,
                )
                return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), f"line {idx}:1")
            if rest and ("/" in rest or "\\" in rest or rest.lower().startswith(("http", "javascript:", "href "))):
                msg, ln, col = format_mermaid_error_one_line(
                    "Chỉ cho phép neo theo node_id, không dùng URL hay đường dẫn tệp trong click",
                    line=idx,
                    column=1,
                )
                return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), f"line {idx}:1")

        edge_count += len(_EDGE_OP_RE.findall(raw_line))
        if edge_count > max_edges:
            msg, ln, col = format_mermaid_error_one_line(
                f"Số cạnh vượt giới hạn {max_edges}",
                line=idx,
                column=1,
            )
            return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), f"line {idx}:1")

        for tok in re.findall(r"(?:^|\s|-->|-\.->|==>)\s*([A-Za-z][A-Za-z0-9_.-]{0,63})(?=\s*(?:\[|\(|\{|$|-->|-\.->|==>))", raw_line):
            if tok not in ("flowchart", "subgraph", "end", "classDef", "class", "style", "linkStyle", "click", "direction") and tok not in seen_id_set:
                seen_id_set.add(tok)
                seen_ids.append(tok)

    if not header_found:
        msg, ln, col = format_mermaid_error_one_line("Thiếu khai báo loại sơ đồ Mermaid hợp lệ", line=1, column=1)
        return MermaidValidationResult(False, msg, ln, col, edge_count, tuple(seen_ids), "line 1:1")

    return MermaidValidationResult(True, None, None, None, edge_count, tuple(seen_ids), None)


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
    emitted_edges = 0
    omitted_edges = 0
    for link in ordered_links:
        src = id_map.get(link.source)
        dst = id_map.get(link.target)
        if not src or not dst or src == dst:
            continue
        if emitted_edges >= MAX_MERMAID_EDGES:
            omitted_edges += 1
            continue
        lbl = _edge_caption(link.count, link.types)
        edge_line = f'    {src} -->|"{lbl}"| {dst}'
        projected_len = sum(len(line) + 1 for line in lines) + len(edge_line) + 1
        if projected_len > MAX_MERMAID_SOURCE_LENGTH - 128:
            omitted_edges += 1
            continue
        lines.append(edge_line)
        emitted_edges += 1

    if omitted_edges:
        note = (
            f"%% Đã ẩn {omitted_edges} cạnh vượt giới hạn {MAX_MERMAID_EDGES} cạnh / {MAX_MERMAID_SOURCE_LENGTH} ký tự"
            if lang == "vi"
            else f"%% Omitted {omitted_edges} edges exceeding {MAX_MERMAID_EDGES} edges / {MAX_MERMAID_SOURCE_LENGTH} chars limit"
        )
        lines.append(note)

    rendered = "\n".join(lines) + "\n"
    if len(rendered) > MAX_MERMAID_SOURCE_LENGTH:
        rendered = rendered[: MAX_MERMAID_SOURCE_LENGTH - 1].rsplit("\n", 1)[0] + "\n"
    return rendered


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


_SAFE_MERMAID_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")


def _safe_ir_mermaid_id(raw_id: object, idx: int) -> str:
    text = str(raw_id or "").strip()
    if _SAFE_MERMAID_ID_RE.match(text) and text.lower() not in (
        "flowchart", "subgraph", "end", "classdef", "class", "style", "linkstyle", "click", "direction"
    ):
        return text
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("_.-")
    if cleaned and cleaned[0].isalpha():
        return cleaned[:64]
    return f"n{idx}"


def _emit_ir_nodes(lines: list[str], kind: str, nodes: list[dict[str, Any]], id_map: dict[str, str], lang: str) -> None:
    if kind == "sequence":
        lines.append("sequenceDiagram")
        for node in nodes:
            mid = id_map[str(node.get("id"))]
            lbl = _safe_label(str(node.get("label") or mid), 40)
            lines.append(f"    participant {mid} as {lbl}")
        if not nodes:
            lines.append(f"    participant n0 as {'Trống' if lang == 'vi' else 'Empty'}")
        return
    if kind == "state":
        lines.append("stateDiagram-v2")
        for node in nodes:
            mid = id_map[str(node.get("id"))]
            lbl = _safe_label(str(node.get("label") or mid), 40)
            lines.append(f'    state "{lbl}" as {mid}')
        return
    if kind == "erd":
        lines.append("erDiagram")
        for node in nodes:
            mid = id_map[str(node.get("id"))]
            lines.append(f"    {mid} {{\n        string label\n    }}")
        return
    lines.extend([
        "flowchart TD",
        "    classDef grounded fill:#dbeafe,stroke:#1d4ed8,color:#0f172a,stroke-width:1.5px",
        "    classDef focus fill:#ede9fe,stroke:#6d28d9,color:#0f172a,stroke-width:2px",
    ])
    for node in nodes:
        mid = id_map[str(node.get("id"))]
        lbl = _safe_label(str(node.get("label") or mid), 44)
        lines.append(f'    {mid}["{lbl}"]:::grounded')
    if not nodes:
        empty_msg = "Chưa có nút sơ đồ" if lang == "vi" else "No diagram nodes"
        lines.append(f'    n0["{empty_msg}"]:::grounded')


def _format_ir_edge_line(kind: str, src: str, dst: str, lbl: str, inferred: bool) -> str:
    if kind == "sequence":
        op = "-->>" if inferred else "->>"
        return f"    {src}{op}{dst}: {lbl}"
    if kind == "state":
        return f"    {src} --> {dst}: {lbl}"
    if kind == "erd":
        return f'    {src} ||--o{{ {dst} : "{lbl}"'
    op = "-.->" if inferred else "-->"
    return f'    {src} {op}|"{lbl}"| {dst}'


def compile_diagram_ir_to_mermaid(
    ir: dict[str, Any],
    *,
    project_name: str = "NexGraph",
    lang: str = "vi",
    include_hypothesis: bool = False,
) -> str:
    """Deterministically compile a `DiagramIr` (I02) to strict-mode-safe Mermaid source."""
    kind = str(ir.get("kind") or "architecture")
    title = _safe_label(project_name, 60)
    rev = _safe_label(str(ir.get("revision") or ""), 40)
    lines: list[str] = [f"%% NexGraph I02 IR ({kind}): {title}"]
    if rev:
        lines.append(f"%% revision: {rev}")

    nodes = list(ir.get("nodes") or [])
    edges = list(ir.get("edges") or [])
    id_map = {str(node.get("id") or f"n{idx}"): _safe_ir_mermaid_id(node.get("id"), idx) for idx, node in enumerate(nodes)}
    _emit_ir_nodes(lines, kind, nodes, id_map, lang)

    emitted = 0
    for edge in edges:
        if emitted >= MAX_MERMAID_EDGES:
            break
        has_ev = bool(edge.get("has_evidence"))
        if not has_ev and not (include_hypothesis and bool(edge.get("is_hypothesis"))):
            continue
        src = id_map.get(str(edge.get("from") or ""))
        dst = id_map.get(str(edge.get("to") or ""))
        if not src or not dst or src == dst:
            continue
        raw_lbl = str(edge.get("label") or "CALLS")
        if not has_ev:
            raw_lbl = f"{raw_lbl} ({'giả thuyết' if lang == 'vi' else 'hypothesis'})"
        lbl = _safe_label(raw_lbl, 36)
        edge_line = _format_ir_edge_line(kind, src, dst, lbl, bool(edge.get("inferred")) or not has_ev)
        if sum(len(ln) + 1 for ln in lines) + len(edge_line) + 1 > MAX_MERMAID_SOURCE_LENGTH - 64:
            break
        lines.append(edge_line)
        emitted += 1

    rendered = "\n".join(lines) + "\n"
    if len(rendered) > MAX_MERMAID_SOURCE_LENGTH:
        rendered = rendered[: MAX_MERMAID_SOURCE_LENGTH - 1].rsplit("\n", 1)[0] + "\n"
    return rendered
