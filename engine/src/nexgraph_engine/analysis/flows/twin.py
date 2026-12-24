"""G011 / C13 — Semantic Twin tất định (AST, docstring, guard và caller ID) tách biệt hoàn toàn với tóm tắt AI."""
from __future__ import annotations

import hashlib
import logging
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.index.call_order import (
    SemanticAstBlock,
    extract_semantic_blocks,
)
from nexgraph_engine.indexing.index.extra_sources import is_source_path
from nexgraph_engine.storage.store.graph_store import GraphStore

logger = logging.getLogger(__name__)
_MAX_TWIN_SOURCE_BYTES = 2 * 1024 * 1024


def _node_allowed(source: SourcePolicy | None, file_rel: str | None, node_id: str, kind: NodeKind) -> bool:
    if source is None:
        return True
    if kind == NodeKind.DIRECTORY:
        return source.allows(node_id.removesuffix("#directory"), directory=True)
    if file_rel is None or file_rel == EXTERNAL_FILE:
        return True
    return source.allows(file_rel)


def _caller_and_callee_ids(
    store: GraphStore,
    node_pk: int,
    *,
    source: SourcePolicy | None,
) -> tuple[list[str], list[str]]:
    in_rows = store.conn.execute(
        "SELECT DISTINCT ns.id_nut, ns.loai_nut, ts.duong_dan_tuong_doi AS file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE c.ma_nut_dich = ? AND c.loai_canh IN ('CALLS', 'HTTP_CALLS', 'HANDLES')"
        " ORDER BY ns.id_nut ASC",
        (node_pk,),
    ).fetchall()
    out_rows = store.conn.execute(
        "SELECT DISTINCT nd.id_nut, nd.loai_nut, td.duong_dan_tuong_doi AS file"
        " FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh IN ('CALLS', 'HTTP_CALLS', 'HANDLES')"
        " ORDER BY nd.id_nut ASC",
        (node_pk,),
    ).fetchall()

    caller_ids = [
        str(r["id_nut"])
        for r in in_rows
        if _node_allowed(source, r["file"], str(r["id_nut"]), NodeKind(str(r["loai_nut"])))
    ]
    callee_ids = [
        str(r["id_nut"])
        for r in out_rows
        if _node_allowed(source, r["file"], str(r["id_nut"]), NodeKind(str(r["loai_nut"])))
    ]
    return caller_ids, callee_ids


def _format_block_summary(block: SemanticAstBlock, caller_ids: list[str]) -> str:
    parts: list[str] = []
    if block.guard_expression:
        parts.append(f"Khi thỏa `{block.guard_expression}`:")
    if block.kind == "early_exit":
        parts.append(f"Thoát sớm (`return`/`throw`) tại L{block.line_start}–L{block.line_end}.")
    elif block.kind == "return":
        parts.append(f"Trả về / kết thúc tại L{block.line_start}–L{block.line_end}.")
    elif block.kind == "parallel" and block.parallel_group is not None:
        targets = ", ".join(block.callees) if block.callees else "các tác vụ"
        parts.append(
            f"Thực thi song song ({block.parallel_group.kind}): {targets} (không ép thứ tự hoàn thành)."
        )
    elif block.kind == "loop":
        targets = ", ".join(block.callees) if block.callees else "các thao tác lặp"
        parts.append(f"Vòng lặp tại L{block.line_start}–L{block.line_end} gọi {targets}.")
    elif block.kind == "branch":
        targets = ", ".join(block.callees) if block.callees else "xử lý nhánh"
        parts.append(f"Rẽ nhánh tại L{block.line_start}–L{block.line_end} ({targets}).")
    elif block.callees:
        parts.append(f"Gọi {', '.join(block.callees)} tại L{block.line_start}.")
    else:
        snippet = " ".join(block.text.split())
        if len(snippet) > 90:
            snippet = snippet[:87] + "..."
        parts.append(f"Thực thi `{snippet}` tại L{block.line_start}.")

    if block.effects:
        eff_desc = ", ".join(
            f"{e.category.upper()}({e.status_code})" if e.status_code is not None else e.category.upper()
            for e in block.effects
        )
        parts.append(f"Tác dụng phụ: {eff_desc}.")
    if caller_ids and not block.guard_expression and block.kind in ("call", "parallel", "early_exit"):
        parts.append(f"Caller liên quan: {len(caller_ids)}.")
    return " ".join(parts)


def _block_payload(
    *,
    node_id: str,
    file_rel: str | None,
    idx: int,
    block: SemanticAstBlock,
    caller_ids: list[str],
) -> dict[str, Any]:
    return {
        "id": f"twin:{node_id}:{idx}",
        "index": idx,
        "kind": block.kind,
        "file": file_rel,
        "line_start": block.line_start,
        "line_end": block.line_end,
        "summary": _format_block_summary(block, caller_ids),
        "guards": [g.to_dict() for g in block.guards],
        "guard_expression": block.guard_expression,
        "parallel_group": block.parallel_group.to_dict() if block.parallel_group else None,
        "effects": [e.to_dict() for e in block.effects],
        "callees": list(block.callees),
        "caller_ids": list(caller_ids) if idx == 1 else [],
        "provenance": "deterministic_ast",
    }


def _normalize_ai_summary(nex_summary: dict[str, Any] | str | None) -> dict[str, Any]:
    if nex_summary is None:
        return {
            "present": False,
            "provenance": "nex_optional",
            "label": "Tóm tắt bổ sung của Nex (tùy chọn)",
            "text": None,
            "model": None,
        }
    if isinstance(nex_summary, str):
        text = nex_summary.strip()
        return {
            "present": bool(text),
            "provenance": "nex_optional",
            "label": "Tóm tắt bổ sung của Nex (tùy chọn)",
            "text": text or None,
            "model": None,
        }
    text_val = nex_summary.get("text")
    text_str = str(text_val).strip() if isinstance(text_val, str) and text_val.strip() else None
    model_val = nex_summary.get("model")
    return {
        "present": text_str is not None,
        "provenance": "nex_optional",
        "label": "Tóm tắt bổ sung của Nex (tùy chọn)",
        "text": text_str,
        "model": str(model_val) if model_val else None,
    }


def _extract_twin_blocks(
    store: GraphStore,
    node: Any,
    file_rel: str | None,
    caller_ids: list[str],
    *,
    root: Path | None,
) -> tuple[str | None, bool, str | None, str | None, list[dict[str, Any]]]:
    revision: str | None = None
    stale = False
    missing_reason: str | None = None
    ast_doc: str | None = None
    blocks: list[dict[str, Any]] = []

    if not file_rel or is_source_path(file_rel):
        return revision, stale, ("external_node" if file_rel is None else None), ast_doc, blocks

    frec = store.file_record(file_rel)
    if frec is not None:
        revision = frec.sha256
    if root is None:
        return revision, stale, "source_unavailable", ast_doc, blocks

    try:
        _, disk_bytes = read_contained_bytes(Path(root), file_rel, max_bytes=_MAX_TWIN_SOURCE_BYTES)
    except FileNotFoundError:
        return revision, True, "file_not_found", ast_doc, blocks
    except (UnsafeProjectPathError, FileTooLargeError, OSError) as exc:
        logger.warning("Không đọc được tệp %s khi dựng Semantic Twin: %s", file_rel, exc)
        return revision, False, "source_unavailable", ast_doc, blocks

    if revision and hashlib.sha256(disk_bytes).hexdigest() != revision:
        stale = True
        missing_reason = "revision_mismatch"

    lang = frec.language if frec is not None else (node.language or "")
    extracted = extract_semantic_blocks(
        lang,
        disk_bytes,
        rel_path=file_rel,
        line_start=node.line_start,
        line_end=node.line_end,
    )
    if extracted is None:
        return revision, stale, missing_reason or "unsupported_language", ast_doc, blocks

    raw_blocks, has_err = extracted
    if has_err and missing_reason is None:
        missing_reason = "ast_parse_error"
    for idx, blk in enumerate(raw_blocks, start=1):
        if blk.docstring and ast_doc is None:
            ast_doc = blk.docstring
        blocks.append(
            _block_payload(
                node_id=node.id,
                file_rel=file_rel,
                idx=idx,
                block=blk,
                caller_ids=caller_ids,
            )
        )
    return revision, stale, missing_reason, ast_doc, blocks


def _fallback_block(
    node: Any,
    file_rel: str | None,
    docstring: str | None,
    caller_ids: list[str],
    callee_ids: list[str],
) -> dict[str, Any]:
    parts = [f"{node.kind.value} `{node.label}`"]
    if node.signature:
        parts.append(f"chữ ký `{node.signature}`")
    if docstring:
        parts.append(f"tài liệu: {docstring}")
    if caller_ids:
        parts.append(f"được gọi bởi {len(caller_ids)} caller ({', '.join(caller_ids[:3])})")
    return {
        "id": f"twin:{node.id}:1",
        "index": 1,
        "kind": "signature",
        "file": file_rel,
        "line_start": node.line_start,
        "line_end": node.line_end or node.line_start,
        "summary": "; ".join(parts) + ".",
        "guards": [],
        "guard_expression": None,
        "parallel_group": None,
        "effects": [],
        "callees": callee_ids,
        "caller_ids": caller_ids,
        "provenance": "deterministic_metadata",
    }


def _build_deterministic_summary(
    node: Any,
    docstring: str | None,
    caller_ids: list[str],
    blocks: list[dict[str, Any]],
) -> str:
    lines: list[str] = []
    if node.signature:
        lines.append(f"Chữ ký: {node.signature}")
    elif node.label:
        lines.append(f"Ký hiệu: {node.label} ({node.kind.value})")
    if docstring:
        lines.append(f"Docstring: {docstring}")
    if caller_ids:
        lines.append(f"Caller ({len(caller_ids)}): {', '.join(caller_ids)}")
    if blocks:
        lines.append(f"Số khối phân tích: {len(blocks)}")
    return "\n".join(lines)


def build_semantic_twin(
    store: GraphStore,
    node_id: str,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    nex_summary: dict[str, Any] | str | None = None,
) -> dict[str, Any]:
    """Dựng Semantic Twin tất định cho một nút từ AST, docstring, guard và caller ID.

    Tách biệt hoàn toàn phần `deterministic` (AST/docstring/guard/caller) khỏi `ai_summary`
    tùy chọn của Nex; không bao giờ trộn nội dung AI vào các khối tất định.
    """
    node = store.get_node(node_id)
    if node is None:
        raise ApiError(404, "unknown_node", f"Không có nút {node_id}")
    if not _node_allowed(source, node.file, node.id, node.kind):
        raise protected_source()

    node_pk = store.pk_of(node.id)
    caller_ids, callee_ids = _caller_and_callee_ids(store, node_pk, source=source)
    file_rel = None if node.file == EXTERNAL_FILE else node.file
    revision, stale, missing_reason, ast_doc, blocks = _extract_twin_blocks(
        store,
        node,
        file_rel,
        caller_ids,
        root=root,
    )
    docstring = node.doc or ast_doc
    if not blocks and node.line_start is not None:
        blocks.append(_fallback_block(node, file_rel, docstring, caller_ids, callee_ids))

    return {
        "node_id": node.id,
        "label": node.label,
        "kind": node.kind.value,
        "file": file_rel,
        "line_start": node.line_start,
        "line_end": node.line_end,
        "revision": revision,
        "stale": stale,
        "missing_reason": missing_reason,
        "provenance": "deterministic",
        "deterministic": {
            "provenance": "deterministic",
            "label": "Mô tả tất định (AST · Docstring · Guard · Caller)",
            "signature": node.signature,
            "docstring": docstring,
            "caller_ids": caller_ids,
            "callee_ids": callee_ids,
            "summary": _build_deterministic_summary(node, docstring, caller_ids, blocks),
            "blocks": blocks,
        },
        "ai_summary": _normalize_ai_summary(nex_summary),
    }


def build_file_semantic_twin(
    store: GraphStore,
    rel_path: str,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Dựng danh sách khối Semantic Twin cho các hàm/phương thức trong một tệp (phục vụ SplitEditor)."""
    if source is not None and not source.allows(rel_path):
        raise protected_source()
    rows = store.conn.execute(
        "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut IN ('function', 'method', 'test')"
        " ORDER BY COALESCE(n.dong_bat_dau, 0) ASC, n.id_nut ASC",
        (rel_path,),
    ).fetchall()
    twins = [
        build_semantic_twin(store, str(r["id_nut"]), root=root, source=source)
        for r in rows
    ]
    blocks = [blk for tw in twins for blk in tw["deterministic"]["blocks"]]
    revision = next((tw["revision"] for tw in twins if tw.get("revision")), None)
    stale = any(tw.get("stale") for tw in twins)
    return {
        "file": rel_path,
        "revision": revision,
        "stale": stale,
        "provenance": "deterministic",
        "twins": twins,
        "blocks": blocks,
    }
