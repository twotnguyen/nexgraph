"""Deterministic post-edit Structural Delta detector (W2.2).

Compares SQLite graph snapshots captured immediately before and after a file
refresh to detect structural regressions in < 50 ms:
- removed_symbols & renamed_symbols (structural fingerprint match)
- dangling_callers & dangling_importers
- signature_changes
- new_import_cycles (delta-only)
- parse_errors

Includes two critical false-positive guards:
- Guard #3232: files with parse errors suppress removal/dangling/signature alerts.
- Guard #3246: renames preserved by an alias (`old = new`, `export { new as old }`,
  `typedef old = new`) are not flagged as dangling callers.
"""
from __future__ import annotations

import hashlib
import re
import sqlite3
import subprocess
import time
from collections import OrderedDict
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.changes.model import FileChange
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.spans import bytes_spans

_SYMBOL_EXCLUDED = ("file", "directory", "repository")
_CHUNK = 400
_LAST_DELTAS: dict[str, dict[str, Any]] = {}
_MAX_REF_SNAPSHOTS = 32
_REF_SNAPSHOTS: OrderedDict[tuple[str, str], dict[str, FileSnapshot]] = OrderedDict()
_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9._/^~@{}][A-Za-z0-9._/^~@{}-]{0,127}$")


@dataclass(frozen=True)
class SymbolSnap:
    node_id: str
    label: str
    qualified_name: str
    kind: str
    file: str
    line_start: int | None
    line_end: int | None
    signature: str | None
    fingerprint: str


@dataclass(frozen=True)
class CallerSnap:
    caller_id: str
    caller_label: str
    caller_file: str
    line: int | None
    target_id: str
    target_label: str
    target_file: str


@dataclass(frozen=True)
class ImporterSnap:
    importer_file: str
    target_file: str
    line: int | None


@dataclass(frozen=True)
class ParseErrorSnap:
    file: str
    kind: str
    message: str
    line: int | None


@dataclass
class FileSnapshot:
    rel_path: str
    exists_in_db: bool = False
    symbols: dict[str, SymbolSnap] = field(default_factory=dict)
    incoming_callers: list[CallerSnap] = field(default_factory=list)
    incoming_importers: list[ImporterSnap] = field(default_factory=list)
    parse_errors: list[ParseErrorSnap] = field(default_factory=list)
    aliases: dict[str, str] = field(default_factory=dict)  # old_name -> new_name


@dataclass
class StructuralDelta:
    touched_files: list[str] = field(default_factory=list)
    removed_symbols: list[dict[str, Any]] = field(default_factory=list)
    renamed_symbols: list[dict[str, Any]] = field(default_factory=list)
    dangling_callers: list[dict[str, Any]] = field(default_factory=list)
    dangling_importers: list[dict[str, Any]] = field(default_factory=list)
    signature_changes: list[dict[str, Any]] = field(default_factory=list)
    new_import_cycles: list[dict[str, Any]] = field(default_factory=list)
    parse_errors: list[dict[str, Any]] = field(default_factory=list)
    suppressed_files: list[str] = field(default_factory=list)
    elapsed_ms: float = 0.0

    @property
    def issue_count(self) -> int:
        return (
            len(self.dangling_callers)
            + len(self.dangling_importers)
            + len(self.new_import_cycles)
            + len(self.parse_errors)
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "touched_files": list(self.touched_files),
            "removed_symbols": list(self.removed_symbols),
            "renamed_symbols": list(self.renamed_symbols),
            "dangling_callers": list(self.dangling_callers),
            "dangling_importers": list(self.dangling_importers),
            "signature_changes": list(self.signature_changes),
            "new_import_cycles": list(self.new_import_cycles),
            "parse_errors": list(self.parse_errors),
            "suppressed_files": list(self.suppressed_files),
            "elapsed_ms": self.elapsed_ms,
        }


def record_last_delta(db_path: Path, delta: StructuralDelta | dict[str, Any]) -> None:
    payload = delta.to_dict() if isinstance(delta, StructuralDelta) else dict(delta)
    _LAST_DELTAS[str(Path(db_path).resolve())] = payload


def get_last_delta(db_path: Path) -> dict[str, Any] | None:
    return _LAST_DELTAS.get(str(Path(db_path).resolve()))


def _norm_sig(sig: str | None) -> str:
    if not sig:
        return ""
    return " ".join(sig.split())


def _symbol_fingerprint(kind: str, signature: str | None, line_start: int | None, line_end: int | None,
                        callees: list[str]) -> str:
    sig_params = ""
    if signature:
        m = re.search(r"\(([^)]*)\)", signature)
        sig_params = _norm_sig(m.group(1)) if m else _norm_sig(signature)
    span = (line_end - line_start) if (line_start is not None and line_end is not None and line_end >= line_start) else -1
    span_bucket = str(span // 3) if span >= 0 else ""
    raw = f"{kind}|{sig_params}|{span_bucket}|{','.join(sorted(set(callees)))}"
    return hashlib.sha1(raw.encode("utf-8", "replace"), usedforsecurity=False).hexdigest()[:16]


def _chunks(items: list[str], size: int = _CHUNK):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def capture_file_snapshots(conn: sqlite3.Connection, rel_paths: Iterable[str]) -> dict[str, FileSnapshot]:
    """Capture minimal structural snapshots for `rel_paths` via batched read-only SQL."""
    paths = sorted({p for p in rel_paths if p})
    snaps = {p: FileSnapshot(rel_path=p) for p in paths}
    if not paths:
        return snaps

    excluded = ",".join(f"'{k}'" for k in _SYMBOL_EXCLUDED)
    for chunk in _chunks(paths):
        marks = ",".join("?" * len(chunk))
        # 1. File existence
        for r in conn.execute(f"SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi IN ({marks})", chunk):
            snaps[r[0]].exists_in_db = True

        # 2. Symbols + outgoing callees for rename fingerprinting
        sym_rows = conn.execute(
            "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.loai_nut,"
            " t.duong_dan_tuong_doi, n.dong_bat_dau, n.dong_ket_thuc, n.chu_ky"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE t.duong_dan_tuong_doi IN ({marks}) AND n.loai_nut NOT IN ({excluded})",
            chunk,
        ).fetchall()
        pks = [r[0] for r in sym_rows]
        callees_by_pk: dict[int, list[str]] = {}
        for i in range(0, len(pks), _CHUNK):
            pk_chunk = pks[i : i + _CHUNK]
            pk_marks = ",".join("?" * len(pk_chunk))
            for cr in conn.execute(
                "SELECT c.ma_nut_nguon, nd.nhan FROM canh c"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                f" WHERE c.loai_canh IN ('CALLS', 'REFERENCES') AND c.ma_nut_nguon IN ({pk_marks})",
                pk_chunk,
            ):
                callees_by_pk.setdefault(cr[0], []).append(str(cr[1]))

        for r in sym_rows:
            pk, nid, label, qname, kind, rel, ls, le, sig = r
            fp = _symbol_fingerprint(kind, sig, ls, le, callees_by_pk.get(pk, []))
            snaps[rel].symbols[nid] = SymbolSnap(
                node_id=nid,
                label=label,
                qualified_name=qname,
                kind=kind,
                file=rel,
                line_start=ls,
                line_end=le,
                signature=sig,
                fingerprint=fp,
            )

        # 3. Incoming callers to symbols in these files
        for r in conn.execute(
            "SELECT ns.id_nut, ns.nhan, ts.duong_dan_tuong_doi, c.dong_bang_chung,"
            " nd.id_nut, nd.nhan, td.duong_dan_tuong_doi"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            f" WHERE c.loai_canh = 'CALLS' AND td.duong_dan_tuong_doi IN ({marks})"
            f" AND nd.loai_nut NOT IN ({excluded})",
            chunk,
        ):
            snaps[r[6]].incoming_callers.append(
                CallerSnap(
                    caller_id=r[0],
                    caller_label=r[1],
                    caller_file=r[2],
                    line=r[3],
                    target_id=r[4],
                    target_label=r[5],
                    target_file=r[6],
                )
            )

        # 4. Incoming importers targeting these files
        for r in conn.execute(
            "SELECT DISTINCT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, min(c.dong_bang_chung)"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            f" WHERE c.loai_canh = 'IMPORTS' AND td.duong_dan_tuong_doi IN ({marks})"
            " AND ts.ma_tep <> td.ma_tep"
            " GROUP BY ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi",
            chunk,
        ):
            snaps[r[1]].incoming_importers.append(ImporterSnap(importer_file=r[0], target_file=r[1], line=r[2]))

        # 5. Parse errors (`loi_phan_tich` joined with `tep`)
        for r in conn.execute(
            "SELECT t.duong_dan_tuong_doi, l.loai, COALESCE(l.chi_tiet, '') FROM loi_phan_tich l"
            " JOIN tep t ON t.ma_tep = l.ma_tep"
            f" WHERE t.duong_dan_tuong_doi IN ({marks}) ORDER BY t.duong_dan_tuong_doi, l.ma_loi",
            chunk,
        ):
            snaps[r[0]].parse_errors.append(
                ParseErrorSnap(file=r[0], kind=r[1], message=r[2], line=None)
            )

    return snaps


def _has_alias_in_source(text: str, old_label: str, new_label: str | None) -> bool:
    if not text or not old_label:
        return False
    esc_old = re.escape(old_label)
    patterns: tuple[str, ...]
    if new_label:
        esc_new = re.escape(new_label)
        patterns = (
            rf"(?m)^\s*(?:export\s+)?(?:const|let|var|final|typedef)?\s*{esc_old}\s*=\s*{esc_new}\b",
            rf"export\s*\{{[^}}]*\b{esc_new}\s+as\s+{esc_old}\b[^}}]*\}}",
            rf"\b{esc_old}\s*=\s*{esc_new}\b",
        )
    else:
        patterns = (
            rf"(?m)^\s*(?:export\s+)?(?:const|let|var|final|typedef)?\s*{esc_old}\s*=\s*\w+",
            rf"export\s*\{{[^}}]*\bas\s+{esc_old}\b[^}}]*\}}",
        )
    return any(re.search(pat, text) for pat in patterns)


def _read_file_text(rel_path: str, root: Path | None, file_texts: dict[str, str] | None) -> str:
    if file_texts is not None and rel_path in file_texts:
        return file_texts[rel_path]
    if root is None:
        return ""
    candidate = root / rel_path
    try:
        if candidate.is_file() and candidate.stat().st_size <= 512 * 1024:
            return candidate.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return ""


def _caller_still_exists(caller_id: str, caller_file: str, after: dict[str, FileSnapshot],
                         after_conn: sqlite3.Connection | None) -> bool:
    if caller_file in after:
        return caller_id in after[caller_file].symbols
    if after_conn is not None:
        return after_conn.execute("SELECT 1 FROM nut WHERE id_nut = ? LIMIT 1", (caller_id,)).fetchone() is not None
    return True


def _file_still_exists(rel_path: str, after: dict[str, FileSnapshot],
                       after_conn: sqlite3.Connection | None) -> bool:
    if rel_path in after:
        return after[rel_path].exists_in_db
    if after_conn is not None:
        return after_conn.execute(
            "SELECT 1 FROM tep WHERE duong_dan_tuong_doi = ? LIMIT 1", (rel_path,)
        ).fetchone() is not None
    return True


def _caller_calls_target(caller_id: str, new_target_id: str, after_conn: sqlite3.Connection | None) -> bool:
    if after_conn is None:
        return False
    row = after_conn.execute(
        "SELECT 1 FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.loai_canh = 'CALLS' AND ns.id_nut = ? AND nd.id_nut = ? LIMIT 1",
        (caller_id, new_target_id),
    ).fetchone()
    return row is not None


def _match_renames(
    removed_list: list[SymbolSnap],
    added_list: list[SymbolSnap],
) -> tuple[dict[str, SymbolSnap], set[str]]:
    renamed_map: dict[str, SymbolSnap] = {}
    used_added: set[str] = set()
    matched_removed: set[str] = set()
    for old_s in sorted(removed_list, key=lambda x: (x.line_start or 0, x.node_id)):
        candidates = [
            new_s
            for new_s in added_list
            if new_s.node_id not in used_added
            and new_s.kind == old_s.kind
            and new_s.label != old_s.label
            and new_s.fingerprint == old_s.fingerprint
        ]
        if len(candidates) == 1:
            new_s = candidates[0]
            used_added.add(new_s.node_id)
            matched_removed.add(old_s.node_id)
            renamed_map[old_s.node_id] = new_s
    return renamed_map, matched_removed


def _diff_single_file(
    rel: str,
    bef: FileSnapshot,
    aft: FileSnapshot,
    after: dict[str, FileSnapshot],
    after_conn: sqlite3.Connection | None,
    delta: StructuralDelta,
    source_text: str,
) -> None:
    if bef.exists_in_db and not aft.exists_in_db:
        for imp in bef.incoming_importers:
            if imp.importer_file != rel and _file_still_exists(imp.importer_file, after, after_conn):
                delta.dangling_importers.append({
                    "importer_file": imp.importer_file,
                    "target_file": rel,
                    "line": imp.line,
                })

    bef_syms, aft_syms = bef.symbols, aft.symbols
    removed_list = [s for nid, s in bef_syms.items() if nid not in aft_syms]
    added_list = [s for nid, s in aft_syms.items() if nid not in bef_syms]
    renamed_map, matched_removed = _match_renames(removed_list, added_list)
    for old_id, new_s in renamed_map.items():
        old_s = bef_syms[old_id]
        delta.renamed_symbols.append({
            "old_node_id": old_s.node_id,
            "new_node_id": new_s.node_id,
            "old_label": old_s.label,
            "new_label": new_s.label,
            "kind": old_s.kind,
            "file": rel,
        })

    removed_ids: set[str] = set()
    for old_s in sorted(removed_list, key=lambda x: (x.line_start or 0, x.node_id)):
        if old_s.node_id in matched_removed:
            continue
        removed_ids.add(old_s.node_id)
        delta.removed_symbols.append({
            "node_id": old_s.node_id,
            "label": old_s.label,
            "qualified_name": old_s.qualified_name,
            "kind": old_s.kind,
            "file": rel,
            "line_start": old_s.line_start,
        })

    for nid in sorted(set(bef_syms) & set(aft_syms)):
        old_s, new_s = bef_syms[nid], aft_syms[nid]
        old_sig, new_sig = _norm_sig(old_s.signature), _norm_sig(new_s.signature)
        if old_sig and new_sig and old_sig != new_sig:
            delta.signature_changes.append({
                "node_id": nid,
                "label": new_s.label,
                "qualified_name": new_s.qualified_name,
                "file": rel,
                "line_start": new_s.line_start,
                "old_signature": old_s.signature,
                "new_signature": new_s.signature,
            })

    aft_labels = {s.label for s in aft_syms.values()}
    aft_caller_pairs = {(c.caller_id, c.target_id) for c in aft.incoming_callers}
    seen_dangling: set[tuple[str, str]] = set()
    for caller in bef.incoming_callers:
        if caller.target_id not in removed_ids and caller.target_id not in renamed_map:
            continue
        if (caller.caller_id, caller.target_id) in seen_dangling:
            continue
        if not _caller_still_exists(caller.caller_id, caller.caller_file, after, after_conn):
            continue
        new_sym = renamed_map.get(caller.target_id)
        if new_sym is not None and (
            (caller.caller_id, new_sym.node_id) in aft_caller_pairs
            or _caller_calls_target(caller.caller_id, new_sym.node_id, after_conn)
        ):
            continue
        if (
            caller.target_label in aft_labels
            or caller.target_label in aft.aliases
            or _has_alias_in_source(source_text, caller.target_label, new_sym.label if new_sym else None)
        ):
            continue
        seen_dangling.add((caller.caller_id, caller.target_id))
        delta.dangling_callers.append({
            "caller_id": caller.caller_id,
            "caller_label": caller.caller_label,
            "caller_file": caller.caller_file,
            "line": caller.line,
            "target_id": caller.target_id,
            "target_label": caller.target_label,
            "target_file": caller.target_file,
        })


def diff_snapshots(
    before: dict[str, FileSnapshot],
    after: dict[str, FileSnapshot],
    touched_paths: Iterable[str],
    *,
    after_conn: sqlite3.Connection | None = None,
    before_cycles: list[dict[str, Any]] | None = None,
    after_cycles: list[dict[str, Any]] | None = None,
    root: Path | None = None,
    file_texts: dict[str, str] | None = None,
) -> StructuralDelta:
    """Compute a deterministic StructuralDelta between before/after snapshots."""
    t0 = time.perf_counter()
    touched = sorted({p for p in touched_paths if p} | set(before) | set(after))
    delta = StructuralDelta(touched_files=touched)

    suppressed: set[str] = set()
    for rel in touched:
        aft = after.get(rel)
        if aft is not None and aft.parse_errors:
            suppressed.add(rel)
            for pe in aft.parse_errors:
                delta.parse_errors.append({
                    "file": pe.file,
                    "kind": pe.kind,
                    "message": pe.message,
                    "line": pe.line,
                })
    delta.suppressed_files = sorted(suppressed)

    for rel in touched:
        if rel in suppressed:
            # Guard #3232: unreliable parse -> report parse_errors only, suppress structural false positives.
            continue
        _diff_single_file(
            rel,
            before.get(rel, FileSnapshot(rel_path=rel)),
            after.get(rel, FileSnapshot(rel_path=rel)),
            after,
            after_conn,
            delta,
            _read_file_text(rel, root, file_texts),
        )

    # Import cycle delta (only newly introduced cycles)
    if after_cycles is None and after_conn is not None and before_cycles is not None:
        after_cycles = import_cycles(after_conn)["cycles"]
    if before_cycles is not None and after_cycles is not None:
        before_sets = {frozenset(c.get("files", [])) for c in before_cycles}
        for cyc in after_cycles:
            files = list(cyc.get("files", []))
            if files and frozenset(files) not in before_sets:
                delta.new_import_cycles.append({"files": files, "size": int(cyc.get("size", len(files)))})

    delta.elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return delta


def fallback_live_delta(conn: sqlite3.Connection, changes: Iterable[FileChange]) -> StructuralDelta:
    """Build a read-only StructuralDelta from current DB error/unresolved/cycle state when no pre-refresh snapshot exists."""
    t0 = time.perf_counter()
    ranges = {f.path: f.ranges for f in changes if f.path}
    touched = sorted(ranges)
    delta = StructuralDelta(touched_files=touched)
    if not touched:
        delta.elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return delta

    suppressed: set[str] = set()
    for chunk in _chunks(touched):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT t.duong_dan_tuong_doi, l.loai, COALESCE(l.chi_tiet, '') FROM loi_phan_tich l"
            " JOIN tep t ON t.ma_tep = l.ma_tep"
            f" WHERE t.duong_dan_tuong_doi IN ({marks}) ORDER BY t.duong_dan_tuong_doi, l.ma_loi",
            chunk,
        ):
            suppressed.add(r[0])
            delta.parse_errors.append({"file": r[0], "kind": r[1], "message": r[2], "line": None})

    delta.suppressed_files = sorted(suppressed)

    # Check unresolved IMPORTS emitted from touched non-suppressed files
    clean_touched = [p for p in touched if p not in suppressed]
    for chunk in _chunks(clean_touched):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(
            "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi, u.dong, u.ten_tham_chieu, u.loai_tham_chieu"
            " FROM tham_chieu_chua_phan_giai u"
            " JOIN nut n ON n.ma_nut = u.ma_nut_nguon"
            " JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE u.trang_thai = 'that_bai' AND t.duong_dan_tuong_doi IN ({marks})"
            " ORDER BY t.duong_dan_tuong_doi, u.dong LIMIT 100",
            chunk,
        ):
            changed = ranges[r[2]]
            if r[5] == "IMPORTS" and (changed is None or any(a <= r[3] <= b for a, b in changed)):
                delta.dangling_importers.append({
                    "importer_file": r[2],
                    "target_file": r[4],
                    "line": r[3],
                })

    touched_set = set(touched)
    for cyc in import_cycles(conn)["cycles"]:
        files = list(cyc.get("files", []))
        if touched_set & set(files):
            delta.new_import_cycles.append({"files": files, "size": int(cyc.get("size", len(files)))})

    delta.elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return delta


@dataclass(frozen=True)
class CursorSymbolResolution:
    """Kết quả ánh xạ con trỏ `(file, ref, side, line)` sang symbol lịch sử hoặc hiện hành."""

    found: bool
    file: str
    ref: str | None
    side: Literal["left", "right"]
    line: int
    symbol: SymbolSnap | None = None
    incoming_callers: list[CallerSnap] = field(default_factory=list)
    source_kind: Literal["snapshot", "git_show", "graph_db", "missing"] = "missing"
    missing_base_snapshot: bool = False
    warning: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "found": self.found,
            "file": self.file,
            "ref": self.ref,
            "side": self.side,
            "line": self.line,
            "symbol": {
                "node_id": self.symbol.node_id,
                "label": self.symbol.label,
                "qualified_name": self.symbol.qualified_name,
                "kind": self.symbol.kind,
                "file": self.symbol.file,
                "line_start": self.symbol.line_start,
                "line_end": self.symbol.line_end,
                "signature": self.symbol.signature,
            } if self.symbol is not None else None,
            "incoming_callers": [
                {
                    "caller_id": c.caller_id,
                    "caller_label": c.caller_label,
                    "caller_file": c.caller_file,
                    "line": c.line,
                    "target_id": c.target_id,
                    "target_label": c.target_label,
                    "target_file": c.target_file,
                }
                for c in self.incoming_callers
            ],
            "source_kind": self.source_kind,
            "missing_base_snapshot": self.missing_base_snapshot,
            "warning": self.warning,
        }


def record_ref_snapshot(db_path: Path, ref: str, snapshots: dict[str, FileSnapshot]) -> None:
    """Lưu snapshot theo `(db_path, ref)` trong bộ nhớ có giới hạn LRU để tra cứu con trỏ lịch sử `side='left'`."""
    key = (str(Path(db_path).resolve()), ref)
    if key in _REF_SNAPSHOTS:
        _REF_SNAPSHOTS.move_to_end(key)
    _REF_SNAPSHOTS[key] = dict(snapshots)
    while len(_REF_SNAPSHOTS) > _MAX_REF_SNAPSHOTS:
        _REF_SNAPSHOTS.popitem(last=False)


def get_ref_snapshot(
    db_path: Path | None,
    ref: str | None,
    rel_path: str | None = None,
) -> FileSnapshot | dict[str, FileSnapshot] | None:
    if db_path is None or not ref:
        return None
    key = (str(Path(db_path).resolve()), ref)
    snaps = _REF_SNAPSHOTS.get(key)
    if snaps is None:
        return None
    _REF_SNAPSHOTS.move_to_end(key)
    if rel_path is None:
        return snaps
    return snaps.get(rel_path)


def clear_ref_snapshots(db_path: Path | None = None) -> None:
    if db_path is None:
        _REF_SNAPSHOTS.clear()
        return
    resolved = str(Path(db_path).resolve())
    for k in [k for k in _REF_SNAPSHOTS if k[0] == resolved]:
        _REF_SNAPSHOTS.pop(k, None)


def _normalize_rel_file(file: str) -> str:
    if not file or "\0" in file:
        return ""
    rel = file.replace("\\", "/").lstrip("/")
    if not rel or rel == "." or ".." in rel.split("/"):
        return ""
    return rel


def _pick_snapshot_symbol(snap: FileSnapshot, line: int) -> SymbolSnap | None:
    containing: list[tuple[int, int, str, SymbolSnap]] = []
    for sym in snap.symbols.values():
        if sym.line_start is None:
            continue
        end = sym.line_end if sym.line_end is not None and sym.line_end >= sym.line_start else sym.line_start
        if sym.line_start <= line <= end:
            containing.append((end - sym.line_start, sym.line_start, sym.node_id, sym))
    if not containing:
        return None
    containing.sort(key=lambda item: (item[0], item[1], item[2]))
    return containing[0][3]


def _git_show_bytes(root: Path, ref: str, rel_path: str) -> bytes | None:
    if not rel_path or "\0" in rel_path:
        return None
    if not _SAFE_GIT_REF_RE.fullmatch(ref):
        return None
    if not (Path(root) / ".git").exists():
        return None
    try:
        out = run_captured(
            safe_git_cmd("show", f"{ref}:{rel_path}"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout


def _db_symbol_at_line(conn: sqlite3.Connection, rel_path: str, line: int) -> SymbolSnap | None:
    excluded = ",".join(f"'{k}'" for k in _SYMBOL_EXCLUDED)
    rows = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.loai_nut,"
        " t.duong_dan_tuong_doi, n.dong_bat_dau, n.dong_ket_thuc, n.chu_ky"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut NOT IN ({excluded})"
        " AND n.dong_bat_dau IS NOT NULL"
        " AND n.dong_bat_dau <= ? AND COALESCE(n.dong_ket_thuc, n.dong_bat_dau) >= ?"
        " ORDER BY (COALESCE(n.dong_ket_thuc, n.dong_bat_dau) - n.dong_bat_dau) ASC, n.ma_nut ASC",
        (rel_path, line, line),
    ).fetchall()
    if not rows:
        return None
    r = rows[0]
    return SymbolSnap(
        node_id=str(r[1]),
        label=str(r[2]),
        qualified_name=str(r[3]),
        kind=str(r[4]),
        file=str(r[5]),
        line_start=r[6],
        line_end=r[7],
        signature=r[8],
        fingerprint="",
    )


def _match_db_symbol_by_name(
    conn: sqlite3.Connection,
    rel_path: str,
    name: str,
    kind: str,
    line_start: int,
) -> SymbolSnap | None:
    excluded = ",".join(f"'{k}'" for k in _SYMBOL_EXCLUDED)
    rows = conn.execute(
        "SELECT n.id_nut, n.nhan, n.ten_day_du, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc, n.chu_ky"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut NOT IN ({excluded})"
        " AND (n.nhan = ? OR n.ten_day_du = ? OR n.ten_day_du LIKE ?)",
        (rel_path, name, name, f"%.{name}"),
    ).fetchall()
    if not rows:
        return None
    best = min(
        rows,
        key=lambda r: (
            0 if r[3] == kind else 1,
            abs((r[4] or line_start) - line_start),
            str(r[0]),
        ),
    )
    return SymbolSnap(
        node_id=str(best[0]),
        label=str(best[1]),
        qualified_name=str(best[2]),
        kind=str(best[3]),
        file=rel_path,
        line_start=best[4],
        line_end=best[5],
        signature=best[6],
        fingerprint="",
    )


def _resolve_from_snapshot(
    snap: FileSnapshot,
    rel: str,
    effective_ref: str | None,
    side: Literal["left", "right"],
    line: int,
) -> CursorSymbolResolution:
    sym = _pick_snapshot_symbol(snap, line)
    callers = (
        [c for c in snap.incoming_callers if c.target_id == sym.node_id]
        if sym is not None
        else []
    )
    return CursorSymbolResolution(
        found=sym is not None,
        file=rel,
        ref=effective_ref,
        side=side,
        line=line,
        symbol=sym,
        incoming_callers=callers,
        source_kind="snapshot",
        missing_base_snapshot=False,
        warning=None if sym is not None else f"Không có ký hiệu tại dòng {line} trong bản {effective_ref or 'base'}.",
    )


def _resolve_from_git_show(
    conn: sqlite3.Connection,
    root: Path,
    ref: str,
    rel: str,
    side: Literal["left", "right"],
    line: int,
) -> CursorSymbolResolution | None:
    content = _git_show_bytes(root, ref, rel)
    if content is None:
        return None
    spans = bytes_spans(content, rel) or []
    containing = [
        sp for sp in spans if sp.start <= line <= max(sp.end, sp.start)
    ]
    if not containing:
        return CursorSymbolResolution(
            found=False,
            file=rel,
            ref=ref,
            side=side,
            line=line,
            symbol=None,
            source_kind="git_show",
            missing_base_snapshot=False,
            warning=f"Không có ký hiệu tại dòng {line} ở ref {ref}.",
        )
    best = min(containing, key=lambda sp: (max(sp.end, sp.start) - sp.start, sp.start, sp.name))
    matched_db = _match_db_symbol_by_name(conn, rel, best.name, best.kind, best.start)
    node_id = matched_db.node_id if matched_db is not None else f"{rel}::{best.name}#{best.kind}"
    sym = SymbolSnap(
        node_id=node_id,
        label=best.name,
        qualified_name=matched_db.qualified_name if matched_db is not None else best.name,
        kind=best.kind,
        file=rel,
        line_start=best.start,
        line_end=best.end,
        signature=best.signature,
        fingerprint="",
    )
    callers: list[CallerSnap] = []
    if matched_db is not None:
        for cr in conn.execute(
            "SELECT ns.id_nut, ns.nhan, ts.duong_dan_tuong_doi, c.dong_bang_chung,"
            " nd.id_nut, nd.nhan, td.duong_dan_tuong_doi"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE c.loai_canh = 'CALLS' AND nd.id_nut = ?",
            (matched_db.node_id,),
        ):
            callers.append(
                CallerSnap(
                    caller_id=str(cr[0]),
                    caller_label=str(cr[1]),
                    caller_file=str(cr[2]),
                    line=cr[3],
                    target_id=str(cr[4]),
                    target_label=str(cr[5]),
                    target_file=str(cr[6]),
                )
            )
    return CursorSymbolResolution(
        found=True,
        file=rel,
        ref=ref,
        side=side,
        line=line,
        symbol=sym,
        incoming_callers=callers,
        source_kind="git_show",
        missing_base_snapshot=False,
        warning=None,
    )


def resolve_historical_cursor(
    conn: sqlite3.Connection,
    *,
    file: str,
    line: int,
    side: Literal["left", "right"] = "right",
    ref: str | None = None,
    base_ref: str | None = None,
    root: Path | None = None,
    db_path: Path | None = None,
    base_snapshot: FileSnapshot | dict[str, FileSnapshot] | None = None,
    source: SourcePolicy | None = None,
) -> CursorSymbolResolution:
    """Ánh xạ con trỏ `(file, ref, side, line)` sang symbol lịch sử/hiện hành.

    Khi `side == 'left'` (dòng đã xoá ở bản cũ), chỉ tra snapshot `base` hoặc `git show <ref>:<file>`;
    nếu thiếu snapshot `base`, trả `missing_base_snapshot=True` kèm cảnh báo rõ ràng và TUYỆT ĐỐI không
    tự thay bằng working tree.
    """
    rel = _normalize_rel_file(file)
    if not rel:
        return CursorSymbolResolution(
            found=False,
            file=file,
            ref=ref,
            side=side,
            line=max(1, int(line)),
            source_kind="missing",
            warning="Đường dẫn tệp không hợp lệ.",
        )
    if source is not None and not source.allows(rel):
        raise protected_source()
    line_num = max(1, int(line))

    if side == "left":
        effective_ref = base_ref or ref or "HEAD"
        snap: FileSnapshot | None = None
        if isinstance(base_snapshot, FileSnapshot) and base_snapshot.rel_path == rel:
            snap = base_snapshot
        elif isinstance(base_snapshot, dict):
            snap = base_snapshot.get(rel)
        if snap is None:
            cached = get_ref_snapshot(db_path, effective_ref, rel)
            if isinstance(cached, FileSnapshot):
                snap = cached
        if snap is not None:
            return _resolve_from_snapshot(snap, rel, effective_ref, "left", line_num)
        if root is not None:
            from_git = _resolve_from_git_show(conn, Path(root), effective_ref, rel, "left", line_num)
            if from_git is not None:
                return from_git
        return CursorSymbolResolution(
            found=False,
            file=rel,
            ref=effective_ref,
            side="left",
            line=line_num,
            symbol=None,
            source_kind="missing",
            missing_base_snapshot=True,
            warning=f"Thiếu snapshot bản cũ ({effective_ref}) cho {rel}; không tự thay bằng working tree.",
        )

    # side == "right"
    if ref and ref not in ("working_tree", "worktree", "INDEX"):
        cached = get_ref_snapshot(db_path, ref, rel)
        if isinstance(cached, FileSnapshot):
            return _resolve_from_snapshot(cached, rel, ref, "right", line_num)
        if root is not None:
            from_git = _resolve_from_git_show(conn, Path(root), ref, rel, "right", line_num)
            if from_git is not None:
                return from_git

    sym = _db_symbol_at_line(conn, rel, line_num)
    if sym is not None:
        return CursorSymbolResolution(
            found=True,
            file=rel,
            ref=ref,
            side="right",
            line=line_num,
            symbol=sym,
            source_kind="graph_db",
            missing_base_snapshot=False,
            warning=None,
        )
    return CursorSymbolResolution(
        found=False,
        file=rel,
        ref=ref,
        side="right",
        line=line_num,
        symbol=None,
        source_kind="graph_db",
        missing_base_snapshot=False,
        warning=f"Không tìm thấy ký hiệu tại {rel}:{line_num} trong chỉ mục hiện tại.",
    )
