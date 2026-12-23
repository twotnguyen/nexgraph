"""Tuần tự hoá kết quả MCP sang Markdown gọn (W1.5).

Loại bỏ phần vỏ JSON lặp lại (~20–26% token tiết kiệm) trong khi giữ nguyên thân hàm ngắn
với định dạng `<dòng>\t<code>` kiểu `Read` để agent không phải gọi đọc tệp bổ sung.
"""
from __future__ import annotations

from typing import Any


def _lang_fence(file_path: str | None) -> str:
    if not file_path:
        return ""
    ext = file_path.rsplit(".", 1)[-1].lower() if "." in file_path else ""
    return {
        "py": "python",
        "ts": "ts",
        "tsx": "tsx",
        "js": "js",
        "jsx": "jsx",
        "dart": "dart",
        "java": "java",
        "cs": "csharp",
        "go": "go",
        "rs": "rust",
        "rb": "ruby",
        "kt": "kotlin",
        "swift": "swift",
        "cpp": "cpp",
        "c": "c",
        "md": "markdown",
        "sql": "sql",
        "yaml": "yaml",
        "yml": "yaml",
        "json": "json",
    }.get(ext, "")


def _format_numbered(code: dict[str, Any]) -> str:
    numbered = code.get("numbered")
    if isinstance(numbered, str) and numbered:
        return numbered
    text = str(code.get("text") or "")
    start = int(code.get("start") or 1)
    return "\n".join(f"{start + i}\t{line}" for i, line in enumerate(text.splitlines()))


def format_explore_markdown(result: dict[str, Any]) -> str:
    """Định dạng kết quả `explore()` / `POST /context` thành Markdown gọn."""
    lines: list[str] = []
    if result.get("stale_banner"):
        lines.append(f"> {result['stale_banner']}")
        lines.append("")
    partial_map = result.get("partial_extractions")
    if isinstance(partial_map, dict) and partial_map:
        for rel_file, info in sorted(partial_map.items()):
            if isinstance(info, dict) and info.get("warning"):
                lines.append(f"> ⚠️ `{rel_file}`: {info['warning']}")
        lines.append("")

    query = result.get("query") or ""
    items = result.get("items") or []
    pointers = result.get("pointers") or []
    deduped = result.get("deduped") or []
    flows = result.get("flows") or []
    blast = result.get("blast_radius")

    header = f"# Explore: {query}" if query else "# Explore"
    meta_parts = [f"items={len(items)}"]
    if pointers:
        meta_parts.append(f"pointers={len(pointers)}")
    if deduped:
        meta_parts.append(f"deduped={len(deduped)}")
    meta_parts.append(f"tokens~{result.get('tokens', 0)}")
    if result.get("truncated"):
        meta_parts.append("truncated=true")
    lines.append(f"{header} ({', '.join(meta_parts)})")

    if result.get("suggestion") and not items and not pointers and not deduped:
        lines.append("")
        lines.append(str(result["suggestion"]))
        return "\n".join(lines)

    for idx, item in enumerate(items, start=1):
        node = item.get("node") or {}
        code = item.get("code") or {}
        label = node.get("qualified_name") or node.get("label") or node.get("id", "?")
        file_path = code.get("file") or node.get("file") or "?"
        start = code.get("start") or node.get("line_start") or 1
        end = code.get("end") or node.get("line_end") or start
        kind = node.get("kind") or ""
        reasons = ",".join(item.get("reasons") or [])
        tag = f" [{kind}{' · ' + reasons if reasons else ''}]" if (kind or reasons) else ""
        fence = _lang_fence(file_path)
        lines.append("")
        lines.append(f"## {idx}. `{label}` (`{file_path}:{start}-{end}`){tag}")
        partial = item.get("partial_extraction")
        if isinstance(partial, dict) and partial.get("warning"):
            lines.append(f"> ⚠️ {partial['warning']}")
        lines.append(f"```{fence}")
        lines.append(_format_numbered(code))
        lines.append("```")

    if deduped:
        lines.append("")
        lines.append("## Đã gửi trong phiên (dedup)")
        for entry in deduped:
            node = entry.get("node") or {}
            label = node.get("label") or node.get("id", "?")
            ref = entry.get("ref") or "?"
            lines.append(f"- `{label}` (`{ref}`) — đã gửi trước đó trong phiên")

    if pointers:
        lines.append("")
        lines.append("## Pointers")
        for ptr in pointers:
            node = ptr.get("node") or {}
            label = node.get("label") or node.get("id", "?")
            loc = ptr.get("pointer") or "?"
            summary = ptr.get("summary") or ""
            tail = f" — `{summary}`" if summary and summary != label else ""
            lines.append(f"- `{label}` `{loc}`{tail}")

    if flows:
        lines.append("")
        lines.append("## Flows")
        for flow in flows:
            name = flow.get("name") or flow.get("label") or f"flow#{flow.get('id', '?')}"
            entry = flow.get("entry") or {}
            entry_label = entry.get("label") if isinstance(entry, dict) else str(entry or "")
            steps = flow.get("steps_count") or flow.get("length")
            extra = f" ({steps} bước)" if steps else ""
            lines.append(f"- `{name}`{': ' + entry_label if entry_label else ''}{extra}")

    if isinstance(blast, dict):
        impacted = blast.get("impacted") or []
        tests = blast.get("tests") or []
        lines.append("")
        lines.append(f"## Blast Radius (impacted={len(impacted)}, tests={len(tests)})")
        for imp in impacted[:15]:
            node = imp.get("node") or {}
            loc = f"{node.get('file')}:{node.get('line_start')}" if node.get("file") else ""
            lines.append(
                f"- `{node.get('label', node.get('id', '?'))}` ({loc}) "
                f"hops={imp.get('hops', '?')} score={imp.get('score', 0):.2f}"
            )
        if tests:
            test_names = ", ".join(f"`{t.get('label', t.get('id', '?'))}`" for t in tests[:10])
            lines.append(f"- Tests: {test_names}")

    return "\n".join(lines)


def format_affected_markdown(result: dict[str, Any]) -> str:
    """Định dạng gọn kết quả `affected()` sang Markdown."""
    seeds = result.get("seeds") or []
    hits = result.get("hits") or []
    seed_labels = ", ".join(f"`{s.get('label', s.get('id', '?'))}`" for s in seeds) or "(none)"
    lines = [
        f"# Affected: {seed_labels} (hits={len(hits)}, depth={result.get('depth', 2)})",
    ]
    if result.get("ambiguous"):
        cands = ", ".join(f"`{n.get('id', '?')}`" for n in result["ambiguous"][:10])
        lines.append(f"- Ambiguous seeds: {cands}")
    if result.get("not_found"):
        lines.append(f"- Not found: {', '.join(result['not_found'])}")
    for hit in hits:
        node = hit.get("node") or {}
        via_file = hit.get("via_file") or node.get("file") or "-"
        via_line = hit.get("via_line") or node.get("line_start")
        loc = f"{via_file}:{via_line}" if via_line else via_file
        lines.append(
            f"- `{node.get('label', node.get('id', '?'))}` "
            f"[{hit.get('via_relation', '?')} d={hit.get('depth', '?')}] `{loc}`"
        )
    return "\n".join(lines)
