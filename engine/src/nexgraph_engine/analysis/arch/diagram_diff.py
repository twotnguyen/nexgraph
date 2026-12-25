"""Static multi-format diagram parser & diff engine (`G031 I03`).

Supports 4 static diagram formats (`mermaid`, `drawio`, `excalidraw`, `svg`)
with strict security hardening:
- Zero XXE / external DTD / entity expansion (`expat` with entity/DOCTYPE handlers disabled + pre-scan).
- Blocks Light-DOM `<template shadowrootmode>`, `<script>`, `<iframe>`, `on*=`, `javascript:`,
  CSS `url()` / `@import` / `image-set()`, external URLs, and duplicate attributes on the same tag.
- Never mutates `graph.db` and respects `SourcePolicy`.
- Resolves nodes by evidence-backed ID first, surfaces ambiguous labels without guessing,
  and collapses opposite-direction edge pairs (`B->C` vs `C->B`) into a single `reversed` finding.
"""
from __future__ import annotations

import hashlib
import json
import re
import xml.parsers.expat as expat
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from html import unescape as html_unescape
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

VALID_DIAGRAM_FORMATS: frozenset[str] = frozenset({"mermaid", "drawio", "excalidraw", "svg"})
MAX_DIAGRAM_BYTES = 2 * 1024 * 1024
MAX_DIAGRAM_ELEMENTS = 5000
MAX_XML_DEPTH = 128
MAX_JSON_DEPTH = 64

_GRAPH_DIFF_EDGE_TYPES = (
    "CALLS",
    "IMPORTS",
    "HTTP_CALLS",
    "HANDLES",
    "NAVIGATES_TO",
    "INHERITS",
    "IMPLEMENTS",
    "REFERENCES",
    "COMPOSES",
    "DEPENDS_ON",
)

_FORBIDDEN_XML_DECL_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b", re.IGNORECASE)
_SHADOW_DOM_RE = re.compile(r"<\s*template\b[^>]*\bshadowrootmode\b", re.IGNORECASE)
_SCRIPT_IFRAME_RE = re.compile(r"<\s*/?\s*(?:script|iframe|object|embed)\b", re.IGNORECASE)
_EVENT_HANDLER_RE = re.compile(r"\bon[a-z0-9_-]+\s*=", re.IGNORECASE)
_DANGEROUS_URI_RE = re.compile(r"(?:javascript|vbscript)\s*:|data\s*:\s*text/html", re.IGNORECASE)
_CSS_EXTERNAL_RE = re.compile(r"(?:url|image-set)\s*\(|@import\b", re.IGNORECASE)
_EXTERNAL_HTTP_RE = re.compile(r"https?://[^\s\"'<>`)]*", re.IGNORECASE)
_SAFE_XMLNS_URL_RE = re.compile(
    r"^https?://(?:www\.w3\.org/\d{4}/(?:svg|xhtml|xlink|XMLSchema(?:-instance)?)|purl\.org/)",
    re.IGNORECASE,
)

_OPEN_TAG_RE = re.compile(r"<([A-Za-z_:][A-Za-z0-9_.:-]*)(\s+[^<>]*?)?/?>", re.DOTALL)
_ATTR_NAME_RE = re.compile(r"""([^\s=/>"'<]+)\s*(?:=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?""")
_HTML_TAG_STRIP_RE = re.compile(r"<[^>]+>")

_MERMAID_RESERVED = frozenset({
    "flowchart", "graph", "td", "tb", "lr", "rl", "bt",
    "sequencediagram", "statediagram", "statediagram-v2", "erdiagram",
    "classdiagram", "subgraph", "end", "classdef", "class", "style",
    "linkstyle", "click", "direction", "participant", "actor", "state",
})
_MERMAID_EDGE_SPLIT_RE = re.compile(
    r"\s*(<-->|<<-->>|-->|-\.->|==>|->>|-->>|<--|---|--x|--o|\.\.>|\.\.\|>)\s*(?:\|([^|]*)\|\s*)?"
)
_MERMAID_NODE_TOKEN_RE = re.compile(
    r'^([A-Za-z0-9_.:/#-]+?)(?:\s*(?:\[\(\s*(.*?)\s*\)\]|\[(?:"([^"]*)"|([^\]]*))\]|\(\((.*?)\)\)|\(\s*(.*?)\s*\)|\{\s*(.*?)\s*\}|>\s*(.*?)\s*\]))?(?::::[A-Za-z0-9_-]+)?$'
)
_MERMAID_PARTICIPANT_RE = re.compile(
    r"^\s*(?:participant|actor)\s+([A-Za-z0-9_.:/-]+)(?:\s+as\s+(.+))?$",
    re.IGNORECASE,
)
_MERMAID_STATE_AS_RE = re.compile(
    r'^\s*state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.:/-]+)\s*$',
    re.IGNORECASE,
)


class _SecurityViolationError(ValueError):
    """Internal exception raised by hardened XML/JSON parsers."""


@dataclass(frozen=True)
class ParsedDiagramNode:
    id: str
    label: str
    explicit_node_id: str | None = None


@dataclass(frozen=True)
class ParsedDiagramEdge:
    source: str
    target: str
    label: str | None = None


@dataclass(frozen=True)
class ParsedDiagram:
    nodes: tuple[ParsedDiagramNode, ...]
    edges: tuple[ParsedDiagramEdge, ...]


@dataclass
class _XmlNode:
    tag: str
    attrs: dict[str, str]
    text: str = ""
    children: list[_XmlNode] | None = None

    def __post_init__(self) -> None:
        if self.children is None:
            self.children = []


def _stable_ir_id_for_node(source_node_id: str) -> str:
    return f"nd_{hashlib.sha256(source_node_id.encode('utf-8')).hexdigest()[:12]}"


def _find_duplicate_tag_attributes(raw_text: str) -> list[str]:
    """Detect duplicate attribute names on the same HTML/SVG/XML tag (case-insensitive)."""
    cleaned = re.sub(r"<!--.*?-->", "", raw_text, flags=re.DOTALL)
    violations: list[str] = []
    seen_viol: set[str] = set()
    for match in _OPEN_TAG_RE.finditer(cleaned):
        attr_blob = match.group(2)
        if not attr_blob:
            continue
        seen_attrs: set[str] = set()
        for attr_match in _ATTR_NAME_RE.finditer(attr_blob):
            name = attr_match.group(1).strip().lower()
            if not name or name.startswith("/"):
                continue
            if name in seen_attrs:
                key = f"duplicate_attribute:{name}"
                if key not in seen_viol:
                    seen_viol.add(key)
                    violations.append(key)
            else:
                seen_attrs.add(name)
    return violations


def _has_external_http_url(sample: str, fmt: str) -> bool:
    for url_match in _EXTERNAL_HTTP_RE.finditer(sample):
        url = url_match.group(0)
        if fmt in ("svg", "drawio") and _SAFE_XMLNS_URL_RE.match(url):
            start = max(0, url_match.start() - 32)
            prefix = sample[start:url_match.start()]
            if re.search(r"\bxmlns(?::[A-Za-z0-9_-]+)?\s*=\s*[\"']$", prefix, re.IGNORECASE):
                continue
        return True
    return False


def _scan_security_violations(raw_text: str, fmt: str) -> list[str]:
    violations: list[str] = []
    decoded = html_unescape(raw_text)
    for sample in (raw_text, decoded):
        if _FORBIDDEN_XML_DECL_RE.search(sample):
            violations.append("xml_dtd_or_entity_forbidden")
        if _SHADOW_DOM_RE.search(sample):
            violations.append("light_dom_shadowrootmode_forbidden")
        if _SCRIPT_IFRAME_RE.search(sample):
            violations.append("active_script_or_embed_tag_forbidden")
        if _EVENT_HANDLER_RE.search(sample):
            violations.append("inline_event_handler_forbidden")
        if _DANGEROUS_URI_RE.search(sample):
            violations.append("dangerous_uri_scheme_forbidden")
        if _CSS_EXTERNAL_RE.search(sample):
            violations.append("css_external_url_or_import_forbidden")
        if _has_external_http_url(sample, fmt):
            violations.append("external_http_url_forbidden")

    if fmt in ("svg", "drawio", "mermaid"):
        violations.extend(_find_duplicate_tag_attributes(raw_text))
    return sorted(set(violations))


def _parse_xml_safely(raw_text: str) -> _XmlNode:
    """Parse XML with expat rejecting DOCTYPE, entity declarations, and external refs."""
    stack: list[_XmlNode] = []
    roots: list[_XmlNode] = []
    element_count = 0

    parser = expat.ParserCreate("utf-8")
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)

    def _reject(*_args: Any, **_kwargs: Any) -> None:
        raise _SecurityViolationError("xml_dtd_or_entity_forbidden")

    parser.StartDoctypeDeclHandler = _reject
    parser.EntityDeclHandler = _reject
    parser.UnparsedEntityDeclHandler = _reject
    parser.NotationDeclHandler = _reject
    parser.ExternalEntityRefHandler = lambda *_a: 0

    def _start(name: str, attrs: dict[str, str]) -> None:
        nonlocal element_count
        element_count += 1
        if element_count > MAX_DIAGRAM_ELEMENTS:
            raise _SecurityViolationError("diagram_element_limit_exceeded")
        if len(stack) >= MAX_XML_DEPTH:
            raise _SecurityViolationError("xml_depth_limit_exceeded")
        node = _XmlNode(tag=name.split("}", 1)[-1], attrs=dict(attrs))
        if stack:
            assert stack[-1].children is not None
            stack[-1].children.append(node)
        else:
            roots.append(node)
        stack.append(node)

    def _end(_name: str) -> None:
        if stack:
            stack.pop()

    def _char(data: str) -> None:
        if stack:
            stack[-1].text += data

    parser.StartElementHandler = _start
    parser.EndElementHandler = _end
    parser.CharacterDataHandler = _char
    parser.Parse(raw_text.encode("utf-8"), True)

    if not roots:
        raise ValueError("Tệp XML rỗng")
    return roots[0]


def _iter_xml(node: _XmlNode) -> list[_XmlNode]:
    out: list[_XmlNode] = [node]
    for child in node.children or ():
        out.extend(_iter_xml(child))
    return out


def _strip_html_label(raw: str) -> str:
    text = _HTML_TAG_STRIP_RE.sub(" ", html_unescape(raw or ""))
    return " ".join(text.split()).strip()


def _parse_mermaid_token(raw_token: str) -> tuple[str, str] | None:
    tok = raw_token.strip()
    if not tok:
        return None
    m = _MERMAID_NODE_TOKEN_RE.match(tok)
    if not m:
        return None
    nid = m.group(1).strip()
    if not nid or nid.lower() in _MERMAID_RESERVED:
        return None
    lbl = next((g for g in m.groups()[1:] if g is not None), "")
    lbl = lbl.strip().strip('"').strip("'") or nid
    return nid, lbl


def _parse_mermaid(raw_text: str) -> ParsedDiagram:
    nodes: dict[str, ParsedDiagramNode] = {}
    edges: list[ParsedDiagramEdge] = []

    def _reg(nid: str, lbl: str) -> None:
        prev = nodes.get(nid)
        if prev is None or (prev.label == prev.id and lbl != nid):
            nodes[nid] = ParsedDiagramNode(id=nid, label=lbl, explicit_node_id=nid)

    for raw_line in raw_text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("%%"):
            continue
        low_head = stripped.split(None, 1)[0].lower()
        if low_head in _MERMAID_RESERVED:
            p_match = _MERMAID_PARTICIPANT_RE.match(stripped)
            if p_match:
                _reg(p_match.group(1), (p_match.group(2) or p_match.group(1)).strip())
                continue
            s_match = _MERMAID_STATE_AS_RE.match(stripped)
            if s_match:
                _reg(s_match.group(2), s_match.group(1).strip())
                continue
            continue
        if low_head.startswith(("classdef", "class", "style", "linkstyle", "click", "direction")):
            continue

        # Sequence syntax `A->>B: label`
        seq_colon = ""
        line_body = stripped
        if ":" in stripped and any(op in stripped for op in ("->>", "-->>", "-->", "-x", "--x")):
            left, _, right = stripped.partition(":")
            if _MERMAID_EDGE_SPLIT_RE.search(left):
                line_body = left.strip()
                seq_colon = right.strip()

        parts = _MERMAID_EDGE_SPLIT_RE.split(line_body)
        if len(parts) == 1:
            parsed = _parse_mermaid_token(parts[0])
            if parsed:
                _reg(parsed[0], parsed[1])
            continue

        # parts layout: [node0, op1, label1, node1, op2, label2, node2, ...]
        idx = 0
        prev_node = _parse_mermaid_token(parts[0])
        if prev_node:
            _reg(prev_node[0], prev_node[1])
        idx = 1
        while idx + 2 < len(parts):
            op = parts[idx]
            edge_lbl = (parts[idx + 1] or seq_colon or "").strip() or None
            nxt_node = _parse_mermaid_token(parts[idx + 2])
            if nxt_node:
                _reg(nxt_node[0], nxt_node[1])
            if prev_node and nxt_node:
                if op == "<--":
                    edges.append(ParsedDiagramEdge(nxt_node[0], prev_node[0], edge_lbl))
                elif op in ("<-->", "<<-->>"):
                    edges.append(ParsedDiagramEdge(prev_node[0], nxt_node[0], edge_lbl))
                    edges.append(ParsedDiagramEdge(nxt_node[0], prev_node[0], edge_lbl))
                else:
                    edges.append(ParsedDiagramEdge(prev_node[0], nxt_node[0], edge_lbl))
            prev_node = nxt_node
            idx += 3

    return ParsedDiagram(tuple(nodes.values()), tuple(edges))


def _parse_drawio(raw_text: str) -> ParsedDiagram:
    root = _parse_xml_safely(raw_text)
    nodes: dict[str, ParsedDiagramNode] = {}
    edges: list[ParsedDiagramEdge] = []

    def _visit(el: _XmlNode, wrapper: _XmlNode | None = None) -> None:
        if el.tag in ("object", "UserObject"):
            for ch in el.children or ():
                _visit(ch, wrapper=el)
            return
        if el.tag == "mxCell":
            cid = (wrapper.attrs.get("id") if wrapper else None) or el.attrs.get("id") or ""
            raw_val = (wrapper.attrs.get("label") if wrapper else None) or el.attrs.get("value") or ""
            label = _strip_html_label(raw_val) or cid
            src = el.attrs.get("source")
            dst = el.attrs.get("target")
            is_edge = el.attrs.get("edge") == "1" or (bool(src) and bool(dst))
            is_vertex = el.attrs.get("vertex") == "1" or (
                not is_edge and bool(cid) and cid not in ("0", "1") and bool(raw_val or el.attrs.get("node_id"))
            )
            if is_edge and src and dst:
                edges.append(ParsedDiagramEdge(src, dst, _strip_html_label(raw_val) or None))
            elif is_vertex and cid:
                exp_id = (wrapper.attrs.get("node_id") if wrapper else None) or el.attrs.get("node_id") or cid
                nodes[cid] = ParsedDiagramNode(id=cid, label=label, explicit_node_id=exp_id)
        for ch in el.children or ():
            _visit(ch)

    _visit(root)
    return ParsedDiagram(tuple(nodes.values()), tuple(edges))


def _check_json_depth(obj: Any, depth: int = 0) -> None:
    if depth > MAX_JSON_DEPTH:
        raise _SecurityViolationError("json_depth_limit_exceeded")
    if isinstance(obj, dict):
        for v in obj.values():
            _check_json_depth(v, depth + 1)
    elif isinstance(obj, list):
        for v in obj:
            _check_json_depth(v, depth + 1)


def _reject_nan_constant(val: str) -> Any:
    raise ValueError(f"JSON constant không hợp lệ: {val}")


def _parse_excalidraw(raw_text: str) -> tuple[ParsedDiagram, list[str]]:
    data = json.loads(raw_text, parse_constant=_reject_nan_constant)
    _check_json_depth(data)
    if not isinstance(data, dict) or not isinstance(data.get("elements"), list):
        raise ValueError("JSON Excalidraw thiếu mảng elements")

    elements = [e for e in data["elements"][:MAX_DIAGRAM_ELEMENTS] if isinstance(e, dict) and not e.get("isDeleted")]
    violations: list[str] = []
    bound_text: dict[str, str] = {}

    for el in elements:
        for field in ("text", "label", "link"):
            val = el.get(field)
            if isinstance(val, str) and val:
                violations.extend(_scan_security_violations(val, "excalidraw"))
        if el.get("type") == "text" and el.get("containerId") and isinstance(el.get("text"), str):
            cid = str(el["containerId"])
            bound_text[cid] = (bound_text.get(cid, "") + " " + el["text"]).strip()

    if violations:
        return ParsedDiagram((), ()), sorted(set(violations))

    nodes: dict[str, ParsedDiagramNode] = {}
    edges: list[ParsedDiagramEdge] = []
    for el in elements:
        etype = str(el.get("type") or "")
        eid = str(el.get("id") or "").strip()
        if not eid:
            continue
        if etype in ("arrow", "line"):
            raw_sb = el.get("startBinding")
            raw_eb = el.get("endBinding")
            sb: dict[str, Any] = raw_sb if isinstance(raw_sb, dict) else {}
            eb: dict[str, Any] = raw_eb if isinstance(raw_eb, dict) else {}
            src = str(sb.get("elementId") or el.get("from") or "").strip()
            dst = str(eb.get("elementId") or el.get("to") or "").strip()
            if src and dst:
                lbl = bound_text.get(eid) or (str(el["label"]).strip() if isinstance(el.get("label"), str) else None)
                s_head = el.get("startArrowhead")
                e_head = el.get("endArrowhead", "arrow")
                if s_head and not e_head:
                    edges.append(ParsedDiagramEdge(dst, src, lbl))
                elif s_head and e_head:
                    edges.append(ParsedDiagramEdge(src, dst, lbl))
                    edges.append(ParsedDiagramEdge(dst, src, lbl))
                else:
                    edges.append(ParsedDiagramEdge(src, dst, lbl))
            continue

        if etype == "text" and el.get("containerId"):
            continue
        raw_custom = el.get("customData")
        custom: dict[str, Any] = raw_custom if isinstance(raw_custom, dict) else {}
        explicit_id = custom.get("node_id") or custom.get("nodeId") or el.get("node_id")
        raw_lbl = bound_text.get(eid) or el.get("text") or el.get("label") or eid
        nodes[eid] = ParsedDiagramNode(
            id=eid,
            label=" ".join(str(raw_lbl).split()).strip() or eid,
            explicit_node_id=str(explicit_id).strip() if isinstance(explicit_id, str) and explicit_id.strip() else eid,
        )

    return ParsedDiagram(tuple(nodes.values()), tuple(edges)), []


def _collect_svg_text(node: _XmlNode) -> str:
    parts: list[str] = []
    for sub in _iter_xml(node):
        if sub.tag in ("text", "tspan", "title") and sub.text.strip():
            parts.append(sub.text.strip())
    return " ".join(parts).strip()


def _parse_svg(raw_text: str) -> ParsedDiagram:
    root = _parse_xml_safely(raw_text)
    nodes: dict[str, ParsedDiagramNode] = {}
    edges: list[ParsedDiagramEdge] = []

    for el in _iter_xml(root):
        cls = el.attrs.get("class") or ""
        if "ng-edge-pill" in cls or el.tag in ("defs", "marker", "style"):
            continue
        src = el.attrs.get("data-from") or el.attrs.get("data-source") or el.attrs.get("data-edge-from")
        dst = el.attrs.get("data-to") or el.attrs.get("data-target") or el.attrs.get("data-edge-to")
        if src and dst:
            lbl = el.attrs.get("data-label") or el.attrs.get("aria-label") or _collect_svg_text(el) or None
            edges.append(ParsedDiagramEdge(src.strip(), dst.strip(), lbl))
            continue

        data_nid = el.attrs.get("data-node-id") or el.attrs.get("data-id")
        el_id = el.attrs.get("id")
        is_node_group = el.tag == "g" and bool(el_id) and (
            "node" in cls.split() or bool(el.attrs.get("data-label")) or any(
                c.tag in ("text", "title") for c in (el.children or ())
            )
        )
        if data_nid or is_node_group:
            nid = (data_nid or el_id or "").strip()
            if not nid:
                continue
            lbl = (
                el.attrs.get("data-label")
                or el.attrs.get("aria-label")
                or _collect_svg_text(el)
                or nid
            )
            nodes[nid] = ParsedDiagramNode(
                id=nid,
                label=" ".join(lbl.split()).strip() or nid,
                explicit_node_id=(data_nid or el_id or nid).strip(),
            )

    return ParsedDiagram(tuple(nodes.values()), tuple(edges))


def parse_diagram_static(source_text: str, diagram_format: str) -> tuple[ParsedDiagram, list[str]]:
    """Statically parse one of `mermaid | drawio | excalidraw | svg` with strict security checks."""
    fmt = (diagram_format or "").strip().lower()
    if fmt not in VALID_DIAGRAM_FORMATS:
        raise ValueError(f"Định dạng sơ đồ không hỗ trợ: {diagram_format!r}")
    if not isinstance(source_text, str) or not source_text.strip():
        return ParsedDiagram((), ()), []
    if len(source_text.encode("utf-8", errors="replace")) > MAX_DIAGRAM_BYTES:
        return ParsedDiagram((), ()), ["diagram_size_limit_exceeded"]

    if fmt == "excalidraw":
        try:
            return _parse_excalidraw(source_text)
        except _SecurityViolationError as exc:
            return ParsedDiagram((), ()), [str(exc)]
        except ValueError as exc:
            return ParsedDiagram((), ()), [f"invalid_json:{exc}"]

    violations = _scan_security_violations(source_text, fmt)
    if violations:
        return ParsedDiagram((), ()), sorted(set(violations))

    try:
        if fmt == "mermaid":
            return _parse_mermaid(source_text), []
        if fmt == "drawio":
            return _parse_drawio(source_text), []
        return _parse_svg(source_text), []
    except _SecurityViolationError as exc:
        return ParsedDiagram((), ()), [str(exc)]
    except expat.ExpatError as exc:
        msg = str(exc).lower()
        if "duplicate attribute" in msg:
            return ParsedDiagram((), ()), ["duplicate_attribute"]
        return ParsedDiagram((), ()), [f"invalid_xml:{exc}"]


def _node_allowed(node: Node, source: SourcePolicy | None) -> bool:
    if source is None:
        return True
    if node.file is None or node.file == EXTERNAL_FILE:
        return True
    return source.allows(node.file)


def _load_allowed_graph_index(
    store: GraphStore,
    source: SourcePolicy | None,
) -> tuple[dict[str, Node], dict[str, list[Node]], str | None]:
    by_id: dict[str, Node] = {}
    by_label: dict[str, list[Node]] = defaultdict(list)

    for row in store.conn.execute("SELECT id_nut FROM nut ORDER BY id_nut"):
        node = store.get_node(str(row[0]))
        if node is None or not _node_allowed(node, source):
            continue
        by_id[node.id] = node
        by_id[_stable_ir_id_for_node(node.id)] = node
        if node.id_graphify and node.id_graphify not in by_id:
            by_id[node.id_graphify] = node
        lbl_key = escape_display_identifier(node.label).strip().casefold()
        if lbl_key:
            by_label[lbl_key].append(node)

    run = store.last_completed_run()
    rev = f"rev:{run[0]}" if run else None
    return by_id, by_label, rev


def _load_scoped_graph_edges(
    store: GraphStore,
    scoped_ids: set[str],
    by_id: dict[str, Node],
) -> dict[tuple[str, str], tuple[str | None, int | None]]:
    if len(scoped_ids) < 2:
        return {}
    marks = ",".join("?" * len(_GRAPH_DIFF_EDGE_TYPES))
    rows = store.conn.execute(
        f"SELECT ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file, c.dong_bang_chung"
        f" FROM canh c"
        f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" WHERE c.loai_canh IN ({marks}) AND ns.id_nut <> nd.id_nut"
        f" ORDER BY c.dong_bang_chung ASC, c.ma_canh ASC",
        _GRAPH_DIFF_EDGE_TYPES,
    ).fetchall()
    out: dict[tuple[str, str], tuple[str | None, int | None]] = {}
    for r in rows:
        s_id, d_id = str(r["src_id"]), str(r["dst_id"])
        if s_id not in scoped_ids or d_id not in scoped_ids:
            continue
        if s_id not in by_id or d_id not in by_id:
            continue
        pair = (s_id, d_id)
        if pair not in out:
            raw_f = r["ev_file"]
            ev_f = None if raw_f in (None, EXTERNAL_FILE) else str(raw_f)
            ev_l = int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None
            out[pair] = (ev_f, ev_l)
    return out


def diff_diagram_with_graph(
    store: GraphStore,
    *,
    source_text: str,
    diagram_format: str,
    source: SourcePolicy | None = None,
    scope_node_ids: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Compare a static diagram (`mermaid`, `drawio`, `excalidraw`, `svg`) against `GraphStore`.

    - Never mutates `GraphStore` / SQLite.
    - Blocks unsafe XML/Light-DOM/external URLs/duplicate attributes before matching.
    - Resolves nodes by evidence-backed ID first; marks multi-candidate labels `ambiguous_node`.
    - Collapses opposite-direction edges (`B->C` vs `C->B`) into 1 `reversed` item.
    """
    fmt = (diagram_format or "").strip().lower()
    if fmt not in VALID_DIAGRAM_FORMATS:
        raise ValueError(f"Định dạng sơ đồ không hỗ trợ: {diagram_format!r}")

    parsed, violations = parse_diagram_static(source_text, fmt)
    by_id, by_label, revision = _load_allowed_graph_index(store, source)

    if violations:
        return {
            "format": fmt,
            "revision": revision,
            "summary": {"match": 0, "reversed": 0, "missing": 0, "extra": 0, "ambiguous": 0},
            "items": [],
            "security_blocked": True,
            "security_violations": violations,
        }

    items: list[dict[str, Any]] = []
    resolved_diag_node: dict[str, str] = {}
    ambiguous_diag_nodes: set[str] = set()
    ambiguous_count = 0

    for d_node in parsed.nodes:
        matched_node = by_id.get(d_node.explicit_node_id or d_node.id) or by_id.get(d_node.id)
        if matched_node is not None:
            resolved_diag_node[d_node.id] = matched_node.id
            continue

        lbl_key = escape_display_identifier(d_node.label).strip().casefold()
        candidates = by_label.get(lbl_key, [])
        if len(candidates) == 1:
            resolved_diag_node[d_node.id] = candidates[0].id
        elif len(candidates) >= 2:
            ambiguous_diag_nodes.add(d_node.id)
            ambiguous_count += 1
            items.append({
                "status": "ambiguous_node",
                "diagram_source": d_node.id,
                "diagram_target": None,
                "graph_source_id": None,
                "graph_target_id": None,
                "label": d_node.label,
                "candidate_node_ids": [c.id for c in candidates],
                "evidence_file": None,
                "evidence_line": None,
                "note": f"Nhãn '{d_node.label}' trùng trên {len(candidates)} nút trong đồ thị; cần người dùng chọn đích.",
            })

    diag_pairs: dict[tuple[str, str], ParsedDiagramEdge] = {}
    extra_unresolved: list[ParsedDiagramEdge] = []
    for edge in parsed.edges:
        g_src = resolved_diag_node.get(edge.source)
        g_dst = resolved_diag_node.get(edge.target)
        if g_src and g_dst and g_src != g_dst:
            diag_pairs.setdefault((g_src, g_dst), edge)
        else:
            extra_unresolved.append(edge)

    scoped_ids = set(resolved_diag_node.values())
    if scope_node_ids:
        for sid in scope_node_ids:
            if sid in by_id:
                scoped_ids.add(by_id[sid].id)

    graph_pairs = _load_scoped_graph_edges(store, scoped_ids, by_id)

    diag_set = set(diag_pairs)
    graph_set = set(graph_pairs)
    matched_set = diag_set & graph_set
    diag_only = diag_set - graph_set
    graph_only = graph_set - diag_set

    match_count = 0
    reversed_count = 0
    missing_count = 0
    extra_count = 0

    for u, v in sorted(matched_set):
        ev_file, ev_line = graph_pairs[(u, v)]
        match_count += 1
        items.append({
            "status": "matched",
            "diagram_source": u,
            "diagram_target": v,
            "graph_source_id": u,
            "graph_target_id": v,
            "label": diag_pairs[(u, v)].label,
            "candidate_node_ids": [],
            "evidence_file": ev_file,
            "evidence_line": ev_line,
            "note": None,
        })

    handled_diag: set[tuple[str, str]] = set()
    for u, v in sorted(diag_only):
        if (v, u) in graph_only:
            ev_file, ev_line = graph_pairs[(v, u)]
            reversed_count += 1
            handled_diag.add((u, v))
            graph_only.remove((v, u))
            items.append({
                "status": "reversed",
                "diagram_source": u,
                "diagram_target": v,
                "graph_source_id": v,
                "graph_target_id": u,
                "label": diag_pairs[(u, v)].label,
                "candidate_node_ids": [],
                "evidence_file": ev_file,
                "evidence_line": ev_line,
                "note": f"Cạnh trên sơ đồ ({u} -> {v}) ngược chiều với mã nguồn ({v} -> {u}).",
            })

    for u, v in sorted(diag_only - handled_diag):
        extra_count += 1
        items.append({
            "status": "extra_in_diagram",
            "diagram_source": u,
            "diagram_target": v,
            "graph_source_id": None,
            "graph_target_id": None,
            "label": diag_pairs[(u, v)].label,
            "candidate_node_ids": [],
            "evidence_file": None,
            "evidence_line": None,
            "note": "Cạnh có trong sơ đồ nhưng chưa thấy trong đồ thị mã hiện tại.",
        })

    for edge in extra_unresolved:
        extra_count += 1
        is_ambig = edge.source in ambiguous_diag_nodes or edge.target in ambiguous_diag_nodes
        items.append({
            "status": "extra_in_diagram",
            "diagram_source": edge.source,
            "diagram_target": edge.target,
            "graph_source_id": None,
            "graph_target_id": None,
            "label": edge.label,
            "candidate_node_ids": [],
            "evidence_file": None,
            "evidence_line": None,
            "note": (
                "Cạnh nối vào nút trùng nhãn mơ hồ, không tự gán theo text."
                if is_ambig
                else "Cạnh nối tới nút chưa ánh xạ được vào đồ thị mã."
            ),
        })

    for u, v in sorted(graph_only):
        ev_file, ev_line = graph_pairs[(u, v)]
        missing_count += 1
        items.append({
            "status": "missing_in_diagram",
            "diagram_source": None,
            "diagram_target": None,
            "graph_source_id": u,
            "graph_target_id": v,
            "label": None,
            "candidate_node_ids": [],
            "evidence_file": ev_file,
            "evidence_line": ev_line,
            "note": "Cạnh tồn tại trong mã nguồn nhưng thiếu trên sơ đồ.",
        })

    return {
        "format": fmt,
        "revision": revision,
        "summary": {
            "match": match_count,
            "reversed": reversed_count,
            "missing": missing_count,
            "extra": extra_count,
            "ambiguous": ambiguous_count,
        },
        "items": items,
        "security_blocked": False,
        "security_violations": [],
    }
