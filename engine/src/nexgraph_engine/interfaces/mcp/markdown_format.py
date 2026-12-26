"""Tuần tự hoá kết quả MCP sang Markdown gọn (W1.5).

Loại bỏ phần vỏ JSON lặp lại (~20–26% token tiết kiệm) trong khi giữ nguyên thân hàm ngắn
với định dạng `<dòng>\t<code>` kiểu `Read` để agent không phải gọi đọc tệp bổ sung.
"""
from __future__ import annotations

from typing import Any

from nexgraph_engine.core.text.sanitize import escape_display_identifier


def _esc(value: Any) -> str:
    return escape_display_identifier(str(value))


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


def _append_explore_items_markdown(lines: list[str], items: list[dict[str, Any]]) -> None:
    for idx, item in enumerate(items, start=1):
        node = item.get("node") or {}
        code = item.get("code") or {}
        label = _esc(node.get("qualified_name") or node.get("label") or node.get("id", "?"))
        raw_file = code.get("file") or node.get("file") or "?"
        file_path = _esc(raw_file)
        start = code.get("start") or node.get("line_start") or 1
        end = code.get("end") or node.get("line_end") or start
        kind = node.get("kind") or ""
        reasons = ",".join(item.get("reasons") or [])
        tag = f" [{kind}{' · ' + reasons if reasons else ''}]" if (kind or reasons) else ""
        fence = _lang_fence(str(raw_file))
        lines.append("")
        lines.append(f"## {idx}. `{label}` (`{file_path}:{start}-{end}`){tag}")
        partial = item.get("partial_extraction")
        if isinstance(partial, dict) and partial.get("warning"):
            lines.append(f"> ⚠️ {partial['warning']}")
        lines.append(f"```{fence}")
        lines.append(_format_numbered(code))
        lines.append("```")


def _append_explore_aux_markdown(
    lines: list[str],
    deduped: list[dict[str, Any]],
    pointers: list[dict[str, Any]],
    flows: list[dict[str, Any]],
) -> None:
    if deduped:
        lines.append("")
        lines.append("## Đã gửi trong phiên (dedup)")
        for entry in deduped:
            node = entry.get("node") or {}
            label = _esc(node.get("label") or node.get("id", "?"))
            ref = _esc(entry.get("ref") or "?")
            lines.append(f"- `{label}` (`{ref}`) — đã gửi trước đó trong phiên")

    if pointers:
        lines.append("")
        lines.append("## Pointers")
        for ptr in pointers:
            node = ptr.get("node") or {}
            label = _esc(node.get("label") or node.get("id", "?"))
            loc = _esc(ptr.get("pointer") or "?")
            summary = _esc(ptr.get("summary") or "")
            tail = f" — `{summary}`" if summary and summary != label else ""
            lines.append(f"- `{label}` `{loc}`{tail}")

    if flows:
        lines.append("")
        lines.append("## Flows")
        for flow in flows:
            name = _esc(flow.get("name") or flow.get("label") or f"flow#{flow.get('id', '?')}")
            entry = flow.get("entry") or {}
            raw_entry = entry.get("label") if isinstance(entry, dict) else str(entry or "")
            entry_label = _esc(raw_entry) if raw_entry else ""
            steps = flow.get("steps_count") or flow.get("length")
            extra = f" ({steps} bước)" if steps else ""
            lines.append(f"- `{name}`{': ' + entry_label if entry_label else ''}{extra}")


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
                lines.append(f"> ⚠️ `{_esc(rel_file)}`: {info['warning']}")
        lines.append("")

    raw_query = result.get("query") or ""
    query = _esc(raw_query) if raw_query else ""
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
    dropped = int(result.get("dropped_ui_anchors") or 0)
    if dropped > 0:
        meta_parts.append(f"dropped_ui_anchors={dropped}")
    meta_parts.append(f"tokens~{result.get('tokens', 0)}")
    if result.get("truncated"):
        meta_parts.append("truncated=true")
    lines.append(f"{header} ({', '.join(meta_parts)})")

    if result.get("suggestion") and not items and not pointers and not deduped:
        lines.append("")
        lines.append(str(result["suggestion"]))
        return "\n".join(lines)

    study_guidance = result.get("study_guidance")
    if isinstance(study_guidance, dict):
        _append_study_guidance_markdown(lines, study_guidance)

    groups = result.get("groups")
    if isinstance(groups, list) and groups:
        _append_groups_markdown(lines, groups)

    _append_explore_items_markdown(lines, items)
    _append_explore_aux_markdown(lines, deduped, pointers, flows)

    if isinstance(blast, dict):
        _append_blast_markdown(lines, blast)

    return "\n".join(lines)


def _append_study_guidance_markdown(lines: list[str], guidance: dict[str, Any]) -> None:
    lines.append("")
    hint_level = guidance.get("hint_level")
    title = f"## Study Guidance (level={hint_level})" if hint_level is not None else "## Study Guidance"
    lines.append(title)
    summary = guidance.get("summary") or guidance.get("prompt") or guidance.get("instruction")
    if isinstance(summary, str) and summary.strip():
        lines.append(f"- {_esc(summary.strip())}")
    for key in ("questions", "hints", "clues", "next_steps", "focus_areas"):
        vals = guidance.get(key)
        if isinstance(vals, list):
            for entry in vals:
                if isinstance(entry, str) and entry.strip():
                    lines.append(f"- {_esc(entry.strip())}")
                elif isinstance(entry, dict):
                    txt = entry.get("text") or entry.get("question") or entry.get("clue") or entry.get("label")
                    if isinstance(txt, str) and txt.strip():
                        lines.append(f"- {_esc(txt.strip())}")


def _append_groups_markdown(lines: list[str], groups: list[Any]) -> None:
    lines.append("")
    lines.append("## Groups")
    for grp in groups:
        if not isinstance(grp, dict):
            continue
        label = _esc(str(grp.get("label") or grp.get("name") or grp.get("id") or "group"))
        gkind = grp.get("kind") or grp.get("group_by")
        members = grp.get("items") or grp.get("node_ids") or grp.get("nodes") or []
        suffix = f" [{gkind}]" if gkind else ""
        lines.append(f"- `{label}`{suffix} ({len(members)} mục)")


def _append_blast_markdown(lines: list[str], blast: dict[str, Any]) -> None:
    impacted = blast.get("impacted") or []
    tests = blast.get("tests") or []
    lines.append("")
    lines.append(f"## Blast Radius (impacted={len(impacted)}, tests={len(tests)})")
    for imp in impacted[:15]:
        node = imp.get("node") or {}
        loc = _esc(f"{node.get('file')}:{node.get('line_start')}") if node.get("file") else ""
        label = _esc(node.get("label", node.get("id", "?")))
        lines.append(
            f"- `{label}` ({loc}) "
            f"hops={imp.get('hops', '?')} score={imp.get('score', 0):.2f}"
        )
    if tests:
        test_names = ", ".join(f"`{_esc(t.get('label', t.get('id', '?')))}`" for t in tests[:10])
        lines.append(f"- Tests: {test_names}")


def format_affected_markdown(result: dict[str, Any]) -> str:
    """Định dạng gọn kết quả `affected()` sang Markdown."""
    seeds = result.get("seeds") or []
    hits = result.get("hits") or []
    seed_labels = ", ".join(f"`{_esc(s.get('label', s.get('id', '?')))}`" for s in seeds) or "(none)"
    lines = [
        f"# Affected: {seed_labels} (hits={len(hits)}, depth={result.get('depth', 2)})",
    ]
    if result.get("ambiguous"):
        cands = ", ".join(f"`{_esc(n.get('id', '?'))}`" for n in result["ambiguous"][:10])
        lines.append(f"- Ambiguous seeds: {cands}")
    if result.get("not_found"):
        lines.append(f"- Not found: {', '.join(_esc(x) for x in result['not_found'])}")
    for hit in hits:
        node = hit.get("node") or {}
        via_file = hit.get("via_file") or node.get("file") or "-"
        via_line = hit.get("via_line") or node.get("line_start")
        loc = _esc(f"{via_file}:{via_line}" if via_line else via_file)
        label = _esc(node.get("label", node.get("id", "?")))
        lines.append(
            f"- `{label}` "
            f"[{hit.get('via_relation', '?')} d={hit.get('depth', '?')}] `{loc}`"
        )
    return "\n".join(lines)
