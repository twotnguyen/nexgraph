"""Dựng nút `document` (mỗi heading một nút) và tham chiếu `DOCUMENTS` (nhắc tên symbol trong `code span`).

Dùng lại bộ đọc Markdown của Graphify; chữ từ docx/xlsx/PDF/bản chép lời được coi như Markdown.
"""
from __future__ import annotations

from dataclasses import dataclass
import re
import tempfile
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import extract_markdown

from nexgraph_engine.indexing.dart.extractor import FileExtraction
from nexgraph_engine.indexing.docs.secrets import sanitize_untrusted_doc_text
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

MIN_MENTION = 3  # `id`, `db`… quá chung, nối vào symbol chỉ ra cạnh sai

_PAGE_MARKER_RE = re.compile(r"^(?:<!--\s*page\s+(\d+)\s*-->|\[page\s+(\d+)\]|##?\s+page\s+(\d+)\b)", re.IGNORECASE)
_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\(([^)\s]+)(?:\s+[^)]*)?\)")
_MD_LINK_RE = re.compile(r"(?<!!)\[[^\]\n]+\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+[^)\n]*)?\)")
_MD_REF_DEF_RE = re.compile(r"^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(<[^>\n]+>|[^\s]+)")
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_DOC_LINK_EXTS = frozenset({
    ".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".html", ".htm", ".pdf", ".docx", ".xlsx",
    ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".kt", ".cs",
    ".dart", ".rb", ".php", ".swift", ".c", ".cpp", ".h", ".hpp", ".sql", ".prisma", ".json",
    ".yaml", ".yml", ".toml", ".proto", ".graphql", ".gql", ".vue", ".svelte",
})
_TABLE_SEP_RE = re.compile(r"^[ \t]*\|[ \t:|-]+\|[ \t]*$")


def _normalize_md_link_target(raw: str) -> str | None:
    """Chuẩn hoá đích liên kết tương đối trong Markdown; bỏ URL ngoài, anchor thuần và đường dẫn không hợp lệ."""
    target = raw.strip()
    if target.startswith("<") and target.endswith(">"):
        target = target[1:-1].strip()
    target = target.split("#", 1)[0].split("?", 1)[0].strip()
    if not target or target.startswith("/") or _URL_SCHEME_RE.match(target):
        return None
    target = target.replace("\\", "/")
    if target.startswith(("./", "../")):
        cleaned = target
    else:
        ext = Path(target).suffix.lower()
        if ext not in _DOC_LINK_EXTS and "/" not in target:
            return None
        cleaned = target
    if not cleaned or len(cleaned) > 480:
        return None
    return cleaned


def _extract_markdown_link_refs(text: str, *, file_id: str) -> list[UnresolvedRef]:
    """Trích liên kết tương đối Markdown (`[label](target.md)`, `[label]: ./target.md`) bỏ qua khối code."""
    refs: list[UnresolvedRef] = []
    seen: set[tuple[str, int]] = set()
    in_fence = False
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        stripped = raw_line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m_ref = _MD_REF_DEF_RE.match(raw_line)
        if m_ref:
            target = _normalize_md_link_target(m_ref.group(1))
            if target and (target, line_no) not in seen:
                seen.add((target, line_no))
                refs.append(UnresolvedRef(source=file_id, name=target, type=EdgeType.REFERENCES, line=line_no, col=m_ref.start(1)))
            continue
        # Xoá nội dung bên trong inline code span nhưng giữ độ dài để giữ nguyên cột gần đúng
        masked = _INLINE_CODE_RE.sub(lambda m: " " * len(m.group(0)), raw_line)
        for m in _MD_LINK_RE.finditer(masked):
            target = _normalize_md_link_target(m.group(1))
            if target and (target, line_no) not in seen:
                seen.add((target, line_no))
                refs.append(UnresolvedRef(source=file_id, name=target, type=EdgeType.REFERENCES, line=line_no, col=m.start(1)))
    return refs


@dataclass(frozen=True)
class DocLocation:
    """Vị trí chuẩn hoá trong tài liệu ngoài (page, image, table, cell, heading, chunk)."""

    location_id: str
    location_kind: str
    location_label: str
    line_start: int
    line_end: int
    untrusted_warnings: tuple[str, ...] = ()


def _safe_doc_label(raw: str, fallback: str) -> str:
    cleaned, _ = sanitize_untrusted_doc_text(raw, redact_secrets_flag=False, neutralize_injections=True)
    text = " ".join(cleaned.split()).strip()[:200]
    return text or fallback


def extract_doc_locations(rel_path: str, text: str, *, language: str | None = None) -> list[DocLocation]:
    """Chuẩn hoá vị trí trang, hình, bảng, cell và heading từ văn bản tài liệu (không dùng basename làm khoá)."""
    if not text or not text.strip():
        return []
    lines = text.splitlines()
    locations: list[DocLocation] = []
    current_page = 1
    saw_explicit_page = False
    image_idx = 0
    table_idx = 0
    i = 0
    in_fence = False

    while i < len(lines):
        line_no = i + 1
        raw_line = lines[i]
        stripped = raw_line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            i += 1
            continue
        if in_fence:
            i += 1
            continue

        if "\f" in raw_line:
            saw_explicit_page = True
            current_page += raw_line.count("\f")
            locations.append(
                DocLocation(
                    location_id=f"{rel_path}::page:{current_page}",
                    location_kind="page",
                    location_label=f"Page {current_page}",
                    line_start=line_no,
                    line_end=line_no,
                )
            )

        pm = _PAGE_MARKER_RE.match(stripped)
        if pm:
            saw_explicit_page = True
            current_page = int(next(g for g in pm.groups() if g is not None))
            locations.append(
                DocLocation(
                    location_id=f"{rel_path}::page:{current_page}",
                    location_kind="page",
                    location_label=f"Page {current_page}",
                    line_start=line_no,
                    line_end=line_no,
                )
            )

        if stripped.startswith("#"):
            m_head = re.match(r"^ {0,3}(#{1,6})[ \t]+(.+)$", raw_line)
            if m_head:
                raw_title = re.sub(r"(?:^|[ \t]+)#+[ \t]*$", "", m_head.group(2).strip())
                clean_title, warns = sanitize_untrusted_doc_text(raw_title, redact_secrets_flag=True)
                label = " ".join(clean_title.split())[:200] or f"Heading L{line_no}"
                locations.append(
                    DocLocation(
                        location_id=f"{rel_path}::heading:{line_no}",
                        location_kind="heading",
                        location_label=label,
                        line_start=line_no,
                        line_end=line_no,
                        untrusted_warnings=tuple(warns),
                    )
                )

        for img in _IMAGE_RE.finditer(raw_line):
            image_idx += 1
            alt = img.group(1).strip()
            src = img.group(2).strip()
            clean_alt, warns = sanitize_untrusted_doc_text(alt or src, redact_secrets_flag=False)
            locations.append(
                DocLocation(
                    location_id=f"{rel_path}::image:{image_idx}@L{line_no}",
                    location_kind="image",
                    location_label=f"Image {image_idx}: {' '.join(clean_alt.split())[:120] or src}",
                    line_start=line_no,
                    line_end=line_no,
                    untrusted_warnings=tuple(warns),
                )
            )

        if (
            stripped.startswith("|")
            and stripped.endswith("|")
            and i + 1 < len(lines)
            and _TABLE_SEP_RE.match(lines[i + 1].strip())
        ):
            table_idx += 1
            t_start = line_no
            headers = [c.strip() for c in stripped.strip("|").split("|")]
            t_end = line_no + 1
            row_idx = 0
            j = i + 2
            while j < len(lines):
                row_s = lines[j].strip()
                if not (row_s.startswith("|") and row_s.endswith("|")):
                    break
                row_idx += 1
                t_end = j + 1
                cells = [c.strip() for c in row_s.strip("|").split("|")]
                for c_idx, cell_val in enumerate(cells, start=1):
                    if not cell_val:
                        continue
                    clean_cell, warns = sanitize_untrusted_doc_text(cell_val, redact_secrets_flag=True)
                    col_name = headers[c_idx - 1] if c_idx - 1 < len(headers) and headers[c_idx - 1] else f"col{c_idx}"
                    locations.append(
                        DocLocation(
                            location_id=f"{rel_path}::cell:{table_idx}:{row_idx}:{c_idx}",
                            location_kind="cell",
                            location_label=f"Table {table_idx} [{row_idx},{col_name}]: {' '.join(clean_cell.split())[:80]}",
                            line_start=t_end,
                            line_end=t_end,
                            untrusted_warnings=tuple(warns),
                        )
                    )
                j += 1
            locations.append(
                DocLocation(
                    location_id=f"{rel_path}::table:{table_idx}@L{t_start}",
                    location_kind="table",
                    location_label=f"Table {table_idx} ({len(headers)} cols, {row_idx} rows)",
                    line_start=t_start,
                    line_end=t_end,
                )
            )
            i = j
            continue

        i += 1

    if language == "pdf" and not saw_explicit_page:
        locations.insert(
            0,
            DocLocation(
                location_id=f"{rel_path}::page:1",
                location_kind="page",
                location_label="Page 1",
                line_start=1,
                line_end=max(1, len(lines)),
            ),
        )
    elif not locations:
        clean_preview, warns = sanitize_untrusted_doc_text(text[:200], redact_secrets_flag=True)
        locations.append(
            DocLocation(
                location_id=f"{rel_path}::chunk:1",
                location_kind="chunk",
                location_label=" ".join(clean_preview.split())[:120] or rel_path,
                line_start=1,
                line_end=max(1, len(lines)),
                untrusted_warnings=tuple(warns),
            )
        )
    return locations


def _line(loc: str | None) -> int:
    m = re.match(r"L(\d+)", loc or "")
    return int(m.group(1)) if m else 1


def extract_document(rel_path: str, text: str, *, file_id: str, fallback_label: str | None = None) -> FileExtraction:
    if not text.strip():
        return FileExtraction()
    with tempfile.TemporaryDirectory(prefix="nexgraph-doc-") as tmp:
        md = Path(tmp) / "doc.md"
        md.write_text(text, encoding="utf-8")
        result = extract_markdown(md)
    if result.get("error"):
        return FileExtraction(errors=[("extract", f"Không đọc được tài liệu: {result['error']}")])

    total = len(text.splitlines()) or 1
    page = next((n["id"] for n in result["nodes"] if n.get("node_kind") == "page"), None)
    heads = sorted((n for n in result["nodes"] if n.get("node_kind") == "heading"),
                   key=lambda n: _line(n.get("source_location")))
    ids: dict[str, str] = {page: file_id} if page else {}
    nodes: list[Node] = []
    used: set[str] = set()
    fallback_edge: list[Edge] = []
    if not heads and fallback_label:
        # Bản chép lời media thường không có heading Markdown: vẫn tạo một nút tài liệu phủ toàn bộ
        # để Inspector mở được nội dung chép lời (section_json đọc qua read_code + transcript_dir).
        label = _safe_doc_label(fallback_label, "Bản chép lời")
        nid = node_id(rel_path, label, NodeKind.DOCUMENT)
        used.add(nid)
        nodes.append(Node(id=nid, kind=NodeKind.DOCUMENT, label=label, qualified_name=label, file=rel_path,
                          line_start=1, line_end=max(1, total), origin=Origin.AST,
                          id_graphify=compute_id_graphify(rel_path, label, NodeKind.DOCUMENT)))
        fallback_edge.append(Edge(source=file_id, target=nid, type=EdgeType.DEFINES))
    for i, h in enumerate(heads):
        start = _line(h.get("source_location"))
        end = _line(heads[i + 1].get("source_location")) - 1 if i + 1 < len(heads) else total
        label = _safe_doc_label(h["label"], f"Mục dòng {start}")
        nid = node_id(rel_path, label, NodeKind.DOCUMENT)
        if nid in used:  # hai heading cùng chữ: cùng quy ước `@dòng` với code
            nid = node_id(rel_path, f"{label}@{start}", NodeKind.DOCUMENT)
        used.add(nid)
        ids[h["id"]] = nid
        nodes.append(Node(id=nid, kind=NodeKind.DOCUMENT, label=label, qualified_name=label, file=rel_path,
                          line_start=start, line_end=max(start, end), origin=Origin.AST,
                          id_graphify=compute_id_graphify(rel_path, label, NodeKind.DOCUMENT)))

    edges = [Edge(source=ids[e["source"]], target=ids[e["target"]], type=EdgeType.DEFINES)
             for e in result["edges"]
             if e["relation"] == "contains" and e["source"] in ids and e["target"] in ids]
    edges.extend(fallback_edge)
    refs: list[UnresolvedRef] = []
    for rc in result.get("raw_calls") or []:
        name = re.sub(r"\(\)$", "", (rc.get("context") or rc.get("callee") or "").strip())
        source = ids.get(rc.get("caller_nid"), file_id)
        if len(re.split(r"\.|::", name)[-1]) < MIN_MENTION:
            continue
        refs.append(UnresolvedRef(source=source, name=name, type=EdgeType.DOCUMENTS,
                                  line=_line(rc.get("source_location")), col=0))
    refs.extend(_extract_markdown_link_refs(text, file_id=file_id))
    return FileExtraction(nodes=nodes, edges=edges, refs=refs)
