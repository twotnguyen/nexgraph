"""Hình dạng JSON v1 dùng chung giữa route HTTP và tool MCP.

Module thuần tuý của tầng domain: không import FastAPI, không import `api.routes_*`.
Route chỉ bọc các hàm này bằng `open_store`, còn MCP gọi trực tiếp (ADR 0002).
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory

from nexgraph_engine.analysis.arch.builder import UnknownBlock, build_view, synced_community_names
from nexgraph_engine.analysis.arch.evidence import evidence_items
from nexgraph_engine.analysis.changes.model import read_changes
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.indexing.docs.text import doc_text
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.analysis.impact.analyze import analyze
from nexgraph_engine.core.ids import EXTERNAL_FILE, is_valid_sha256
from nexgraph_engine.indexing.index.extra_sources import is_source_language, is_source_path
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, DOC_LANGUAGES, FULL_SUPPORT, language_of, sha256_file, source_path
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source, safe_project_path
from nexgraph_engine.core.text.terms import NO_MATCH_SUGGESTION, has_words
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import edge_json as _edge_json_base
from nexgraph_engine.storage.store.json_v1 import node_json as _node_json_base
from nexgraph_engine.storage.store.models import Hyperedge, Node, StoredEdge
from nexgraph_engine.storage.store.search import build_match_query, search

MAX_CODE_LINES = 2000
MAX_CODE_FILE_BYTES = 2 * 1024 * 1024  # 2 MB — chặn OOM khi đọc tệp quá lớn qua /code (ENG-06)
CONVERTED_LANGUAGES = ("docx", "xlsx", "pdf", "html")  # HTML index qua bản Markdown: đọc lại cùng bản để khớp dòng


def node_json(n: Node) -> dict:
    """JSON v1 của nút kèm `community_id`/`community_label` (None ở tầng không có store).

    Giữ nguyên khoá cũ `community` của `json_v1`; các hàm có `store` điền cộng đồng thật
    qua `_node_dicts` (từ `ma_khoi` + `synced_community_names`, tôn trọng `nhan_cum`).
    """
    return {**_node_json_base(n), "community_id": None, "community_label": None}


def edge_json(se: StoredEdge) -> dict:
    """JSON v1 của cạnh; `call_order`/`control_label` do `json_v1` phát, chỉ bổ sung khi thiếu."""
    out = _edge_json_base(se)
    out.setdefault("call_order", se.edge.call_order)
    out.setdefault("control_label", se.edge.control_label)
    return out


def _node_dicts(store: GraphStore, nodes: list[Node], source: SourcePolicy | None = None) -> list[dict]:
    """`node_json` cho cả danh sách, điền `community_id`/`community_label` thật từ `ma_khoi`.

    Khi có `source`: cộng đồng chứa tệp bị chính sách loại thì che nhãn thành None
    (khán giả model không thấy tên cụm dựng từ nguồn bị loại).
    """
    members: dict[str, int] = {}
    for nid, cid in store.conn.execute("SELECT id_nut, ma_khoi FROM nut WHERE ma_khoi IS NOT NULL"):
        members[nid] = int(cid)
    names = synced_community_names(store.conn) if members else {}
    masked: set[int] = set()
    if source is not None:
        for cid in set(members.values()):
            paths = [r[0] for r in store.conn.execute(
                "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.ma_khoi = ?", (cid,))]
            if any(not source.allows(p) for p in paths):
                masked.add(cid)
    out: list[dict] = []
    for n in nodes:
        d = node_json(n)
        cid = members.get(n.id)
        d["community_id"] = cid
        d["community_label"] = names.get(cid) if cid is not None and cid not in masked else None
        out.append(d)
    return out


def hyperedge_json(he: Hyperedge) -> dict:
    """Hình dạng JSON v1 cho một siêu cạnh (`sieu_canh`, schema v10)."""
    return {
        "id": he.id,
        "label": he.label,
        "relation": he.relation,
        "nodes": list(he.nodes),
        "confidence": he.confidence.value,
        "confidence_score": he.confidence_score,
        "origin": he.origin.value,
        "rationale": he.rationale,
        "file": he.file,
    }


def stats_json(store: GraphStore, root: Path, sources_dir: Path | None = None,
               *, out_dir: Path | None = None) -> dict:
    stats = store.stats()
    ext = store.file_record(EXTERNAL_FILE)
    if ext is not None:
        langs = dict(stats["languages"])
        remaining = langs.get(ext.language, 0) - 1
        if remaining > 0:
            langs[ext.language] = remaining
        else:
            langs.pop(ext.language, None)
        stats = {**stats, "files": max(0, stats["files"] - 1), "languages": langs}
    generic = sorted(lang for lang in stats["languages"] if lang not in FULL_SUPPORT and lang not in DOC_LANGUAGES
                     and lang != "external" and not is_source_language(lang))
    return {
        **stats,
        "hyperedge_count": int(stats.get("hyperedges", 0)),
        "generic_languages": generic,
        **freshness(store, root, sources_dir, out_dir=out_dir),
    }


def get_node_json(store: GraphStore, node_id: str, *, source: SourcePolicy | None = None) -> dict:
    node = store.get_node(node_id)
    if node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")
    hyperedges = [hyperedge_json(he) for he in store.list_hyperedges(node_ids=[node.id])]
    return {
        **_node_dicts(store, [node], source)[0],
        "hyperedge_count": len(hyperedges),
        "hyperedges": hyperedges,
    }


def parse_edge_types(names) -> set[EdgeType]:
    try:
        return {EdgeType(t) for t in names if t}
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Loại cạnh không hợp lệ: {exc}") from exc


def neighbors_json(store: GraphStore, node: str, types: set[EdgeType] | None, direction: str, depth: int,
                   limit: int, *, source: SourcePolicy | None = None) -> dict:
    try:
        hood = store.neighbors(node, types=types, direction=direction, depth=depth, limit=limit)  # type: ignore[arg-type]
    except KeyError as exc:
        raise ApiError(404, "unknown_node", f"Không có nút {node}") from exc
    return {"nodes": _node_dicts(store, hood.nodes, source), "edges": [edge_json(e) for e in hood.edges],
            "truncated": hood.truncated, "total": hood.total}


def _validate_code_bytes(data: bytes, display: str) -> bytes:
    if len(data) > MAX_CODE_FILE_BYTES:
        limit_mb = MAX_CODE_FILE_BYTES // (1024 * 1024)
        raise ApiError(413, "file_too_large", f"Tệp quá lớn để đọc dạng mã (vượt {limit_mb} MB): {display}")
    if b"\x00" in data:
        raise ApiError(415, "binary_file", f"Tệp nhị phân, không đọc dạng chữ được: {display}")
    return data


def _read_bounded_text_bytes(target: Path, display: str) -> bytes:
    try:
        st = target.stat()
    except OSError as exc:
        raise ApiError(404, "file_not_found", f"Tệp không còn tồn tại: {display}") from exc
    if st.st_size > MAX_CODE_FILE_BYTES:
        limit_mb = MAX_CODE_FILE_BYTES // (1024 * 1024)
        raise ApiError(413, "file_too_large", f"Tệp quá lớn để đọc dạng mã (vượt {limit_mb} MB): {display}")
    try:
        with target.open("rb") as fh:
            data = fh.read(MAX_CODE_FILE_BYTES + 1)
    except OSError as exc:
        raise ApiError(404, "file_not_found", f"Không đọc được tệp: {display}") from exc
    return _validate_code_bytes(data, display)


def _read_cached_transcript(transcript_dir: Path | None, sha256: str, file: str) -> list[str]:
    if not is_valid_sha256(sha256):
        raise ApiError(400, "bad_graph_data", f"Mã băm tệp không hợp lệ trong CSDL: {file}")
    cached: Path | None = None
    if transcript_dir is not None:
        base = transcript_dir.resolve()
        candidate = base / f"{sha256}.txt"
        if candidate.is_symlink() or (candidate.exists() and not candidate.resolve().is_relative_to(base)):
            raise ApiError(400, "bad_path", "Đường dẫn bản chép lời không an toàn")
        cached = candidate
    if cached is None or not cached.is_file():
        raise ApiError(404, "no_text", f"Chưa có nội dung chữ cho {file}")
    return _read_bounded_text_bytes(cached, file).decode("utf-8", errors="replace").splitlines()


def _load_code_lines(record, path: Path, file: str, *, transcript_dir: Path | None,
                     snapshot: bytes | None) -> tuple[list[str], bytes | None]:
    if record.language in ("media", "google_workspace"):
        # audio/video, lối tắt Google: phục vụ chữ đã lưu lúc index, không đọc lại tệp hay gọi gws
        return _read_cached_transcript(transcript_dir, record.sha256, file), None
    if record.language in CONVERTED_LANGUAGES:  # docx/xlsx/PDF: chuyển lại sang chữ, cùng hàm lúc index
        if snapshot is None:
            return doc_text(path, record.language).splitlines(), None
        # Bộ chuyển đổi mở tên tệp. Chỉ đưa cho nó các byte đã xác nhận từ handle.
        with TemporaryDirectory(prefix="nexgraph-ai-doc-") as tmp:
            document = Path(tmp) / f"document.{record.language}"
            document.write_bytes(snapshot)
            return doc_text(document, record.language).splitlines(), None
    raw_bytes = _validate_code_bytes(snapshot, file) if snapshot is not None else _read_bounded_text_bytes(path, file)
    return raw_bytes.decode("utf-8", errors="replace").splitlines(), raw_bytes


def read_code(store: GraphStore, root: Path, file: str, start: int | None, end: int | None, *,
              transcript_dir: Path | None = None, source: SourcePolicy | None = None,
              sources_dir: Path | None = None, redact_documents: bool = False) -> dict:
    if is_source_path(file):
        raise ApiError(404, "file_not_found", "Nút đến từ nguồn bổ sung, không có mã nguồn")
    source_name = file
    external = source_path(root, file, sources_dir)
    if external is not None:  # nguồn tải từ URL: ngoài dự án nên không qua .gitignore, nhưng vẫn theo mẫu loại trừ AI
        if source is not None and not source.allows(file):
            raise protected_source()
        path = external
        if source is not None:
            source = SourcePolicy(external.parent)
            source_name = external.name
            path = source.root / source_name
    else:
        path = source.resolve(file) if source else safe_project_path(root, file)
    record = store.file_record(file)
    if record is None:  # chỉ phục vụ tệp đã được lập chỉ mục (không đọc .git, .nexgraph, khóa bí mật...)
        raise ApiError(404, "file_not_found", f"Tệp chưa được lập chỉ mục: {file}")
    if not path.is_file():
        raise ApiError(404, "file_not_found", f"Tệp không còn tồn tại: {file}")
    first = 1 if start is None else start
    if first < 1 or (end is not None and (end < first or end - first + 1 > MAX_CODE_LINES)):
        raise ApiError(400, "bad_param", f"start >= 1, end >= start, tối đa {MAX_CODE_LINES} dòng mỗi lần")
    cached_text = record.language in ("media", "google_workspace")
    snapshot = source.read(source_name, path) if source and not cached_text else None
    lines, raw_bytes = _load_code_lines(record, path, file, transcript_dir=transcript_dir, snapshot=snapshot)
    # Đường tới model: tài liệu trả bản đã che (re-review #52 Important 2). Tệp mã giữ nguyên.
    is_document = redact_documents and record.language in DOC_LANGUAGES | CONFIG_LANGUAGES and record.language != "image"
    pre_redacted = False
    if is_document and any("PRIVATE KEY" in line for line in lines):
        # Khối PEM: che cả tệp (giữ số dòng) để dải bắt đầu giữa khối vẫn không lộ thân base64.
        lines = redact_doc_secrets("\n".join(lines)).splitlines()
        pre_redacted = True
    last = min(len(lines), end if end is not None else first + MAX_CODE_LINES - 1)
    if raw_bytes is not None:
        digest = hashlib.sha256(raw_bytes).hexdigest()
    elif snapshot is not None:
        digest = hashlib.sha256(snapshot).hexdigest()
    else:
        digest = sha256_file(path)
    # REV-21: chỉ cắt ngầm khi người đọc không truyền `end` mà tệp dài hơn giới hạn; xin dải cụ thể thì
    # trả đúng dải đó, không tính là cắt (MCP/UI đọc cả tệp mới là chỗ trước đây mất dòng mà không báo).
    truncated = end is None and last < len(lines)
    text = "\n".join(lines[first - 1:last])
    if is_document and not pre_redacted:
        text = redact_doc_secrets(text)
    return {"file": file, "start": first, "end": last, "text": text,
            "language": language_of(file) or record.language, "stale": digest != record.sha256,
            "truncated": truncated}


def search_json(store: GraphStore, q: str, kinds, limit: int, *, source: SourcePolicy | None = None,
                mode: str = "keyword", data_dir: Path | None = None,
                project_id: str | None = None, any_terms: bool = False) -> list[dict]:
    if not q.strip():
        raise ApiError(400, "bad_param", "Cần ít nhất một từ để tìm kiếm")
    if mode not in ("keyword", "semantic", "hybrid"):
        raise ApiError(400, "bad_param", f"Chế độ tìm kiếm không hợp lệ: {mode}")
    try:
        wanted = {NodeKind(k) for k in kinds if k} if kinds else None
    except ValueError as exc:
        raise ApiError(400, "bad_param", f"Loại nút không hợp lệ: {exc}") from exc
    if mode == "keyword":
        if build_match_query(q) is None:
            # Câu toàn hư từ (vd "làm sao") trả cùng gợi ý thân thiện với ask/context (M5, review 23/11).
            if has_words(q):
                raise ApiError(400, "bad_param", NO_MATCH_SUGGESTION)
            # Truy vấn chỉ gồm ký tự đặc biệt FTS5 (`"`, `*`, `()`…): trả rỗng 200 OK thay vì HTTP 400.
            return []
        hits = search(store.conn, q, kinds=wanted, limit=limit, any_terms=any_terms)
    else:
        from nexgraph_engine.analysis.semantic_search.search import (
            SemanticSearchUnavailable,
            merge_hybrid,
            semantic_hits_weighted,
        )
        if data_dir is None:
            raise ApiError(400, "bad_param", "Tìm kiếm ngữ nghĩa cần thư mục dữ liệu engine")
        try:
            vector_hits, weight = semantic_hits_weighted(
                store, Path("."), q, data_dir=Path(data_dir), project_id=project_id, source=source,
                limit=max(limit, 20), kinds=wanted)
        except SemanticSearchUnavailable as exc:
            raise ApiError(400, "semantic_disabled", str(exc)) from exc
        if mode == "semantic":
            hits = vector_hits[:limit]
        else:
            keyword_hits = ([] if build_match_query(q) is None
                            else search(store.conn, q, kinds=wanted, limit=max(limit, 20), any_terms=True))
            hits = merge_hybrid(keyword_hits, vector_hits, weight, limit)
    nodes_by_id = {d["id"]: d for d in _node_dicts(store, [n for n, _ in hits], source)}
    return [{"node": nodes_by_id[n.id], "score": score} for n, score in hits]


def architecture_json(conn, parent: str | None) -> dict:
    try:
        view = build_view(conn, parent or None)
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {parent}") from exc
    return {
        "parent": {"id": view.parent[0], "label": view.parent[1]} if view.parent else None,
        "blocks": [{"id": b.id, "label": b.label, "kind": b.kind, "size": b.size, "symbols": b.symbols,
                    "drillable": b.drillable} for b in view.blocks],
        "links": [{"from": l.source, "to": l.target, "count": l.count, "types": l.types} for l in view.links],
    }


def evidence_json(conn, from_: str, to: str, limit: int) -> list[dict]:
    try:
        items = evidence_items(conn, from_, to, limit=limit)
    except UnknownBlock as exc:
        raise ApiError(404, "unknown_block", f"Không có khối {exc.args[0]}") from exc
    return [{
        "edge": edge_json(it.edge),
        "file": it.edge.file,
        "line": it.edge.edge.line,
        "source_label": it.source_label,
        "target_label": it.target_label,
        "target_file": it.target_file,
    } for it in items]


def changes_json(store, root, *, include_http: bool = True, source: SourcePolicy | None = None) -> dict:
    cs = read_changes(root, store)
    report = analyze(store.conn, cs, include_http=include_http)
    changed = _node_dicts(store, list(report.changed_nodes), source)
    impacted = _node_dicts(store, [i.node for i in report.impacted], source)
    return {
        "base": cs.base, "base_commit": cs.base_commit, "note": cs.note,
        "changed_files": [{"path": f.path, "status": f.status, "old_path": f.old_path} for f in cs.files],
        "changed_nodes": changed,
        "impacted": [{"node": node, "score": i.score, "hops": i.hops}
                     for node, i in zip(impacted, report.impacted, strict=True)],
        "tests": _node_dicts(store, list(report.tests), source),
        "test_gaps": _node_dicts(store, list(report.test_gaps), source),
        "truncated": cs.truncated or report.truncated,
    }
