"""Dựng nút `document` (mỗi heading một nút) và tham chiếu `DOCUMENTS` (nhắc tên symbol trong `code span`).

Dùng lại bộ đọc Markdown của Graphify; chữ từ docx/xlsx/PDF/bản chép lời được coi như Markdown.
"""
from __future__ import annotations

import re
import tempfile
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import extract_markdown

from nexgraph_engine.indexing.dart.extractor import FileExtraction
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

MIN_MENTION = 3  # `id`, `db`… quá chung, nối vào symbol chỉ ra cạnh sai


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
        label = fallback_label.strip()[:200] or "Bản chép lời"
        nid = node_id(rel_path, label, NodeKind.DOCUMENT)
        used.add(nid)
        nodes.append(Node(id=nid, kind=NodeKind.DOCUMENT, label=label, qualified_name=label, file=rel_path,
                          line_start=1, line_end=max(1, total), origin=Origin.AST,
                          id_graphify=compute_id_graphify(rel_path, label, NodeKind.DOCUMENT)))
        fallback_edge.append(Edge(source=file_id, target=nid, type=EdgeType.DEFINES))
    for i, h in enumerate(heads):
        start = _line(h.get("source_location"))
        end = _line(heads[i + 1].get("source_location")) - 1 if i + 1 < len(heads) else total
        label = h["label"].strip()[:200] or f"Mục dòng {start}"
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
    return FileExtraction(nodes=nodes, edges=edges, refs=refs)
