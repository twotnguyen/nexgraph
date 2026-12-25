"""Phân tích traceback đa ngôn ngữ (Python, Node/JS, Java, Rust, Go) & điều tra lỗi (G029 F06).

Đặc điểm:
- Bảo toàn khung đầu và khung cuối khi gặp dòng phân cách cắt cụt (`#4086`: `... N frames omitted ...`,
  `... N more`, `[Previous line repeated ...]`, v.v.) và gắn cờ `separator_truncated=True`.
- Kiểm soát đường dẫn chặt trong `root` & tuân thủ `SourcePolicy` (không mở tệp ngoài dự án).
- Trả danh sách `candidates` rõ ràng khi trùng basename (2 tệp trùng tên không tự đoán 1).
- Gắn liên kết symbol (`nut`), luồng thực thi (`buoc_luong`), chẩn đoán (`unify_diagnostics`) và cờ `stale`.
"""
from __future__ import annotations

import os
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from nexgraph_engine.analysis.changes.freshness import _disk_changed_paths
from nexgraph_engine.analysis.diagnostics.unify import unify_diagnostics
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.indexing.index.source_state import _git_head
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_TRACEBACK_BYTES = 512 * 1024
MAX_TRACEBACK_LINES = 2000

_PY_FRAME_RE = re.compile(
    r'^\s*File\s+"([^"]+)"\s*,\s*line\s+(\d+)(?:\s*,\s*in\s+([^\s,]+.*))?$'
)
_NODE_PAREN_RE = re.compile(
    r"^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$"
)
_NODE_BARE_RE = re.compile(
    r"^\s*at\s+(?:async\s+)?((?:file://|[A-Za-z]:[/\\]|/|(?:\.{1,2}/)?[\w.\-/\\]+?\.[cm]?[jt]sx?)):(\d+):(\d+)\s*$"
)
_JAVA_FRAME_RE = re.compile(
    r"^\s*at\s+([\w.$<>-]+)\(([^():]+):(\d+)\)\s*$"
)
_RUST_AT_RE = re.compile(
    r"^\s*at\s+(.+?):(\d+)(?::(\d+))?\s*$"
)
_RUST_PANIC_RE = re.compile(
    r"panicked\s+at\s+([^\s:]+):(\d+):(\d+)"
)
_RUST_FN_HEADER_RE = re.compile(
    r"^\s*\d+:\s+(.+?)(?:\s+\(0x[0-9a-fA-F]+\))?\s*$"
)
_GO_LOC_RE = re.compile(
    r"^\s+([^\s:]+\.go):(\d+)(?:\s+\+0x[0-9a-fA-F]+)?\s*$"
)
_GO_FN_HEADER_RE = re.compile(
    r"^([^\s]+?)(?:\([^()]*\))?\s*$"
)

_SEPARATOR_PATTERNS = (
    re.compile(r"^\s*\.\.\.\s*\d+\s+(?:more|common frames omitted|frames?\s+omitted)\b", re.IGNORECASE),
    re.compile(r"^\s*(?:\.\.\.|---|<)\s*.*(?:frames?\s+omitted|more\s+frames|truncated|elided|skipped)\b", re.IGNORECASE),
    re.compile(r"^\s*\[Previous line repeated \d+ more times\]\s*$", re.IGNORECASE),
    re.compile(r"^\s*\.\.\.\s*$"),
)


def _is_separator_line(line: str) -> bool:
    return any(pat.match(line) for pat in _SEPARATOR_PATTERNS)


def _extract_raw_lines(raw_text: str) -> tuple[list[str], bool]:
    encoded = raw_text.encode("utf-8", errors="replace")
    raw_truncated = False
    if len(encoded) > MAX_TRACEBACK_BYTES:
        half = MAX_TRACEBACK_BYTES // 2
        head = encoded[:half].decode("utf-8", errors="ignore")
        tail = encoded[-half:].decode("utf-8", errors="ignore")
        lines = [*head.splitlines(), "--- raw truncated ---", *tail.splitlines()]
        raw_truncated = True
    else:
        lines = raw_text.splitlines()

    if len(lines) > MAX_TRACEBACK_LINES:
        half_lines = MAX_TRACEBACK_LINES // 2
        lines = [*lines[:half_lines], "--- raw truncated ---", *lines[-half_lines:]]
        raw_truncated = True
    return lines, raw_truncated


def _parse_frame_lines(lines: list[str]) -> tuple[list[dict[str, Any]], bool]:
    """Parse đa ngôn ngữ tuần tự; không dừng khi gặp dòng phân cách cắt cụt."""
    parsed: list[dict[str, Any]] = []
    separator_truncated = False
    pending_rust_fn: str | None = None
    pending_go_fn: str | None = None

    for line in lines:
        if _is_separator_line(line):
            separator_truncated = True
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _PY_FRAME_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": m.group(3).strip() if m.group(3) else None,
                "file_raw": m.group(1).strip(),
                "line": int(m.group(2)),
                "col": None,
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _JAVA_FRAME_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": m.group(1).strip(),
                "file_raw": m.group(2).strip(),
                "line": int(m.group(3)),
                "col": None,
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _NODE_PAREN_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": m.group(1).strip(),
                "file_raw": m.group(2).strip(),
                "line": int(m.group(3)),
                "col": int(m.group(4)),
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _NODE_BARE_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": None,
                "file_raw": m.group(1).strip(),
                "line": int(m.group(2)),
                "col": int(m.group(3)),
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _RUST_AT_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": pending_rust_fn,
                "file_raw": m.group(1).strip(),
                "line": int(m.group(2)),
                "col": int(m.group(3)) if m.group(3) else None,
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _RUST_PANIC_RE.search(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": "panic",
                "file_raw": m.group(1).strip(),
                "line": int(m.group(2)),
                "col": int(m.group(3)),
            })
            pending_rust_fn = None
            pending_go_fn = None
            continue

        m = _GO_LOC_RE.match(line)
        if m:
            parsed.append({
                "raw_line": line.strip(),
                "function_name": pending_go_fn,
                "file_raw": m.group(1).strip(),
                "line": int(m.group(2)),
                "col": None,
            })
            pending_go_fn = None
            pending_rust_fn = None
            continue

        rm = _RUST_FN_HEADER_RE.match(line)
        if rm:
            pending_rust_fn = rm.group(1).strip()
            pending_go_fn = None
            continue

        gm = _GO_FN_HEADER_RE.match(line)
        if gm and not line.startswith((" ", "\t")) and ("." in gm.group(1) or "/" in gm.group(1)):
            pending_go_fn = gm.group(1).strip()
            pending_rust_fn = None
            continue

        pending_rust_fn = None
        pending_go_fn = None

    return parsed, separator_truncated


def _load_allowed_files(store: GraphStore, source_policy: SourcePolicy | None) -> list[str]:
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep"
        " WHERE duong_dan_tuong_doi NOT LIKE '%://%' AND duong_dan_tuong_doi != ?"
        " ORDER BY duong_dan_tuong_doi",
        (EXTERNAL_FILE,),
    ).fetchall()
    out: list[str] = []
    for (raw_rel,) in rows:
        rel = str(raw_rel)
        if source_policy is not None and not source_policy.allows(rel):
            continue
        out.append(rel)
    return out


def _load_file_symbols(
    store: GraphStore,
    allowed_files: set[str],
) -> tuple[dict[str, list[tuple[int, str, str, int, int]]], dict[str, str]]:
    symbols_by_file: dict[str, list[tuple[int, str, str, int, int]]] = {}
    file_node_ids: dict[str, str] = {}
    rows = store.conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut"
    ).fetchall()
    for pk, nid, kind, label, start, end, raw_rel in rows:
        rel = str(raw_rel)
        if rel not in allowed_files:
            continue
        if str(kind) == "file":
            file_node_ids[rel] = str(nid)
            continue
        s = int(start) if start is not None else 1
        e = int(end) if end is not None else s
        symbols_by_file.setdefault(rel, []).append((int(pk), str(nid), str(label), s, e))

    for syms in symbols_by_file.values():
        syms.sort(key=lambda item: (item[4] - item[3], item[3], item[1]))
    return symbols_by_file, file_node_ids


def _resolve_symbol_and_flows(
    store: GraphStore,
    rel_path: str,
    line: int,
    fn_name: str | None,
    symbols_by_file: dict[str, list[tuple[int, str, str, int, int]]],
    file_node_ids: dict[str, str],
) -> tuple[str | None, str | None, list[int]]:
    syms = symbols_by_file.get(rel_path, [])
    chosen_pk: int | None = None
    chosen_id: str | None = None
    chosen_label: str | None = None

    containing = [s for s in syms if s[3] <= line <= s[4]]
    if containing:
        chosen_pk, chosen_id, chosen_label, _s, _e = containing[0]
    elif fn_name:
        bare_fn = fn_name.rsplit(".", 1)[-1].rsplit("::", 1)[-1].removesuffix("()")
        for pk, nid, label, _s, _e in syms:
            if label.removesuffix("()") == bare_fn:
                chosen_pk, chosen_id, chosen_label = pk, nid, label
                break
    if chosen_id is None:
        chosen_id = file_node_ids.get(rel_path)

    flow_ids: list[int] = []
    if chosen_pk is not None:
        flow_rows = store.conn.execute(
            "SELECT DISTINCT ma_luong FROM buoc_luong WHERE ma_nut = ? ORDER BY ma_luong",
            (chosen_pk,),
        ).fetchall()
        flow_ids = [int(r[0]) for r in flow_rows]
    return chosen_id, chosen_label, flow_ids


def _match_file_candidates(
    file_raw: str | None,
    root_resolved: Path,
    allowed_files: list[str],
    allowed_set: set[str],
    source_policy: SourcePolicy | None,
) -> tuple[bool, bool, list[str]]:
    """Trả `(in_project, ambiguous_basename, matched_rel_paths)`. Không mở tệp ngoài `root`."""
    if not file_raw or "\x00" in file_raw:
        return False, False, []
    cleaned = file_raw.strip().replace("\\", "/")
    if cleaned.lower().startswith("file://"):
        import urllib.parse

        parsed = urllib.parse.urlparse(cleaned)
        cleaned = urllib.parse.unquote(parsed.path or "")
        if len(cleaned) >= 3 and cleaned[0] == "/" and cleaned[2] == ":":
            cleaned = cleaned[1:]

    if cleaned.startswith("./"):
        cleaned = cleaned[2:]

    parts = PurePosixPath(cleaned).parts
    if ".." in parts:
        return False, False, []

    is_abs = cleaned.startswith("/") or bool(PureWindowsPath(cleaned).drive)
    if is_abs:
        try:
            resolved = Path(cleaned).resolve()
            if not resolved.is_relative_to(root_resolved):
                return False, False, []
            rel = resolved.relative_to(root_resolved).as_posix()
        except (OSError, RuntimeError, ValueError):
            return False, False, []
        if source_policy is not None and not source_policy.allows(rel):
            return False, False, []
        if rel in allowed_set:
            return True, False, [rel]
        return False, False, []

    if source_policy is not None and not source_policy.allows(cleaned):
        return False, False, []

    if cleaned in allowed_set:
        return True, False, [cleaned]

    if "/" not in cleaned:
        matches = [f for f in allowed_files if PurePosixPath(f).name == cleaned]
        if not matches and os.name == "nt":
            low = cleaned.lower()
            matches = [f for f in allowed_files if PurePosixPath(f).name.lower() == low]
        if len(matches) == 1:
            return True, False, matches
        if len(matches) >= 2:
            return True, True, matches
        return False, False, []

    suffix = f"/{cleaned}"
    matches = [f for f in allowed_files if f.endswith(suffix)]
    if len(matches) == 1:
        return True, False, matches
    if len(matches) >= 2:
        return True, True, matches
    return False, False, []


def investigate_traceback(
    store: GraphStore,
    root: Path,
    traceback_text: str,
    *,
    source_policy: SourcePolicy | None = None,
    selected_candidates: dict[int, str] | None = None,
    working_tree_revision: str | None = None,
    lsp_diagnostics: list[dict[str, Any]] | None = None,
    lint_diagnostics: list[dict[str, Any]] | None = None,
    sarif_reports: list[str | dict[str, Any]] | None = None,
    include_ast_rules: bool = False,
) -> dict[str, Any]:
    """Phân tích traceback đa ngôn ngữ, kiểm `SourcePolicy`, nối luồng/chẩn đoán và gắn cờ stale."""
    store.conn.execute("PRAGMA trusted_schema = OFF")
    if not isinstance(traceback_text, str):
        raise ValueError("traceback_text phải là chuỗi")

    root_resolved = Path(root).resolve()
    lines, raw_truncated = _extract_raw_lines(traceback_text)
    raw_frames, separator_truncated = _parse_frame_lines(lines)

    allowed_files = _load_allowed_files(store, source_policy)
    allowed_set = set(allowed_files)
    symbols_by_file, file_node_ids = _load_file_symbols(store, allowed_set)

    last_run = store.last_completed_run()
    index_commit = last_run[1] if last_run else None
    current_rev = working_tree_revision or _git_head(root_resolved) or index_commit
    rev_changed = bool(index_commit and current_rev and index_commit != current_rev)

    disk_unavailable = False
    try:
        changed_files = set(_disk_changed_paths(store, root_resolved))
    except OSError:
        changed_files = set()
        disk_unavailable = True

    frames_out: list[dict[str, Any]] = []
    linked_flows_set: set[int] = set()
    resolved_files_for_diag: set[str] = set()
    overrides = selected_candidates or {}

    for idx, rf in enumerate(raw_frames):
        ln = int(rf["line"]) if rf.get("line") is not None else 1
        fn_name = rf.get("function_name")
        file_raw = rf.get("file_raw")
        in_project, ambiguous, matched_rels = _match_file_candidates(
            file_raw, root_resolved, allowed_files, allowed_set, source_policy
        )

        candidates: list[dict[str, Any]] = []
        cand_flows_by_file: dict[str, list[int]] = {}
        for rel in matched_rels:
            nid, sym_label, fids = _resolve_symbol_and_flows(
                store, rel, ln, fn_name, symbols_by_file, file_node_ids
            )
            cand_flows_by_file[rel] = fids
            candidates.append({
                "file": rel,
                "line": ln,
                "node_id": nid,
                "symbol_label": sym_label,
                "match_confidence": "basename_ambiguous" if ambiguous else "exact",
            })

        selected: dict[str, Any] | None = None
        if not ambiguous and len(candidates) == 1:
            selected = candidates[0]
        elif idx in overrides:
            wanted = overrides[idx]
            selected = next((c for c in candidates if c["file"] == wanted), None)

        rel_path = selected["file"] if selected else None
        node_id = selected["node_id"] if selected else None
        frame_flows = cand_flows_by_file.get(rel_path, []) if rel_path else []
        linked_flows_set.update(frame_flows)
        if rel_path:
            resolved_files_for_diag.add(rel_path)

        frame_stale = bool(
            rev_changed
            or disk_unavailable
            or (rel_path is not None and rel_path in changed_files)
            or (ambiguous and any(c["file"] in changed_files for c in candidates))
        )

        frames_out.append({
            "index": idx,
            "raw_line": rf["raw_line"],
            "function_name": fn_name,
            "file_raw": file_raw,
            "rel_path": rel_path,
            "line": ln,
            "col": rf.get("col"),
            "in_project": in_project,
            "ambiguous_basename": ambiguous and selected is None,
            "candidates": candidates,
            "selected_candidate": selected,
            "node_id": node_id,
            "flow_ids": frame_flows,
            "stale": frame_stale,
        })

    linked_diagnostics: list[dict[str, Any]] = []
    if resolved_files_for_diag:
        diag_res = unify_diagnostics(
            store,
            root_resolved,
            lsp_diagnostics=lsp_diagnostics,
            lint_diagnostics=lint_diagnostics,
            sarif_reports=sarif_reports,
            include_ast_rules=include_ast_rules,
            include_parser=True,
            include_scip=False,
            working_tree_revision=current_rev,
            source_policy=source_policy,
        )
        linked_diagnostics = [
            it for it in diag_res["items"] if it.get("file") in resolved_files_for_diag
        ]

    overall_stale = rev_changed or disk_unavailable or any(f["stale"] for f in frames_out)
    suggested_checks: list[str] = []
    if any(f["ambiguous_basename"] for f in frames_out):
        suggested_checks.append("Có khung trùng tên tệp (basename); cần người dùng chọn đúng candidate trước khi suy luận.")
    if separator_truncated:
        suggested_checks.append("Traceback có dòng phân cách cắt cụt; giữ nguyên khung đầu và khung cuối để đối chiếu.")
    if overall_stale:
        suggested_checks.append("Mã nguồn hoặc revision đã thay đổi sau lần lập chỉ mục gần nhất; nên làm mới chỉ mục trước khi kết luận.")
    if linked_flows_set:
        suggested_checks.append(f"Đối chiếu các luồng liên quan: {', '.join(str(fid) for fid in sorted(linked_flows_set))}.")
    if linked_diagnostics:
        suggested_checks.append(f"Kiểm tra {len(linked_diagnostics)} chẩn đoán gắn với các tệp trong traceback.")

    return {
        "raw_truncated": raw_truncated,
        "separator_truncated": separator_truncated,
        "frames": frames_out,
        "linked_flows": sorted(linked_flows_set),
        "linked_diagnostics": linked_diagnostics,
        "suggested_checks": suggested_checks,
        "stale": overall_stale,
        "revision": current_rev,
    }
