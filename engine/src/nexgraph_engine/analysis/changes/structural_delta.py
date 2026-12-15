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
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.changes.model import FileChange

_SYMBOL_EXCLUDED = ("file", "directory", "repository")
_CHUNK = 400
_LAST_DELTAS: dict[str, dict[str, Any]] = {}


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
