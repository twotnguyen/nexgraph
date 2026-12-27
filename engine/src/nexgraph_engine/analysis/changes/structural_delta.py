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

import ast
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
from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text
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
    signature_diff: list[dict[str, Any]] = field(default_factory=list)
    caller_snapshots: list[dict[str, Any]] = field(default_factory=list)
    uncertain_contracts: list[dict[str, Any]] = field(default_factory=list)
    pure_deletions: list[str] = field(default_factory=list)
    hunks: list[dict[str, Any]] = field(default_factory=list)
    fail_closed: bool = False
    elapsed_ms: float = 0.0

    @property
    def issue_count(self) -> int:
        breaking = sum(
            1
            for item in self.signature_diff
            if item.get("breaking_kind") in ("arity_required_added", "keyword_changed", "async_changed", "removed")
            and not item.get("fail_closed")
        )
        return (
            len(self.dangling_callers)
            + len(self.dangling_importers)
            + len(self.new_import_cycles)
            + len(self.parse_errors)
            + breaking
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
            "signature_diff": list(self.signature_diff),
            "caller_snapshots": list(self.caller_snapshots),
            "uncertain_contracts": list(self.uncertain_contracts),
            "pure_deletions": list(self.pure_deletions),
            "hunks": list(self.hunks),
            "fail_closed": self.fail_closed,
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


def _read_file_text(
    rel_path: str,
    root: Path | None,
    file_texts: dict[str, str] | None,
    source: SourcePolicy | None = None,
    *,
    canonical_root: Path | None = None,
    verified_dirs: set[Path] | None = None,
) -> str:
    if file_texts is not None and rel_path in file_texts:
        return file_texts[rel_path]
    if root is None:
        return ""
    if source is not None:
        if not source.allows(rel_path):
            return ""
        try:
            resolved = source.resolve(rel_path)
            if not resolved.is_file():
                return ""
            raw = source.read(rel_path, resolved)
            return raw.decode("utf-8", errors="replace")
        except (ApiError, OSError):
            return ""
    try:
        _, text = read_contained_text(
            root,
            rel_path,
            max_bytes=MAX_MODEL_SOURCE_BYTES,
            canonical_root=canonical_root,
            verified_dirs=verified_dirs,
        )
        return text
    except (FileNotFoundError, UnsafeProjectPathError, OSError, ValueError):
        return ""


def _repo_has_disk_files(root: Path | None, conn: sqlite3.Connection | None) -> bool:
    if root is None or not Path(root).is_dir():
        return False
    if (Path(root) / ".git").exists():
        return True
    if conn is None:
        return False
    try:
        rows = conn.execute("SELECT duong_dan_tuong_doi FROM tep LIMIT 20").fetchall()
    except sqlite3.Error:
        return False
    return any((Path(root) / str(r[0])).is_file() for r in rows)


def _source_has_symbol(text: str, rel_path: str, label: str) -> bool:
    if not text or not label:
        return False
    spans = bytes_spans(text.encode("utf-8", "replace"), rel_path)
    if spans is not None:
        return any(sp.name == label for sp in spans)
    return bool(re.search(rf"\b{re.escape(label)}\b", text))


def _caller_still_exists(
    caller_id: str,
    caller_file: str,
    after: dict[str, FileSnapshot],
    after_conn: sqlite3.Connection | None,
    *,
    caller_label: str | None = None,
    root: Path | None = None,
    file_texts: dict[str, str] | None = None,
    source: SourcePolicy | None = None,
) -> bool:
    if caller_file in after:
        if caller_id in after[caller_file].symbols:
            return True
        return bool(caller_label and any(s.label == caller_label for s in after[caller_file].symbols.values()))
    if file_texts is not None and caller_file in file_texts:
        if not caller_label:
            return True
        return _source_has_symbol(file_texts[caller_file], caller_file, caller_label)
    if root is not None and _repo_has_disk_files(root, after_conn):
        disk_text = _read_file_text(caller_file, root, None, source=source)
        if not disk_text:
            return False
        if caller_label:
            return _source_has_symbol(disk_text, caller_file, caller_label)
        return True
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


@dataclass(frozen=True)
class _ParsedContract:
    is_async: bool = False
    pos_params: tuple[str, ...] = ()
    pos_only_params: frozenset[str] = frozenset()
    kw_only_params: frozenset[str] = frozenset()
    required_pos_count: int = 0
    max_pos_count: int | None = 0
    required_kw_only: frozenset[str] = frozenset()
    all_kw_names: frozenset[str] = frozenset()
    has_varargs: bool = False
    has_kwargs: bool = False
    unparseable: bool = False
    reason: str | None = None


@dataclass(frozen=True)
class _CallSiteEvidence:
    caller_label: str | None
    caller_file: str
    line: int
    target_name: str
    positional_count: int
    keyword_names: tuple[str, ...] = ()
    has_star_args: bool = False
    has_double_star_kwargs: bool = False
    is_awaited: bool = False
    is_dynamic_dispatch: bool = False
    dynamic_reason: str | None = None


def _split_csv_top_level(inner: str) -> list[str]:
    items: list[str] = []
    paren = bracket = brace = angle = 0
    quote: str | None = None
    escaped = False
    buf: list[str] = []
    for idx, ch in enumerate(inner):
        if quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<":
            prev_ch = inner[idx - 1] if idx > 0 else ""
            next_ch = inner[idx + 1] if idx + 1 < len(inner) else ""
            if prev_ch not in ("=", "<", "-") and next_ch != "=":
                angle += 1
        elif ch == ">":
            prev_ch = inner[idx - 1] if idx > 0 else ""
            if prev_ch not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == "," and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            part = "".join(buf).strip()
            if part:
                items.append(part)
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _parse_python_contract(sig: str) -> _ParsedContract | None:
    cleaned = sig.strip()
    lines = [ln for ln in cleaned.splitlines() if not ln.lstrip().startswith("@")]
    header = " ".join(lines).strip()
    if not re.match(r"^(?:async\s+)?def\s+", header):
        return None
    stmt = header.rstrip(":").strip() + ":\n    pass\n"
    try:
        mod = ast.parse(stmt)
    except SyntaxError:
        return None
    if not mod.body or not isinstance(mod.body[0], (ast.FunctionDef, ast.AsyncFunctionDef)):
        return None
    fn = mod.body[0]
    is_async = isinstance(fn, ast.AsyncFunctionDef)
    all_pos = list(fn.args.posonlyargs) + list(fn.args.args)
    if all_pos and all_pos[0].arg in ("self", "cls"):
        all_pos = all_pos[1:]
    pos_names = tuple(a.arg for a in all_pos)
    pos_only = frozenset(a.arg for a in fn.args.posonlyargs if a.arg not in ("self", "cls"))
    n_pos = len(all_pos)
    n_pos_defaults = min(len(fn.args.defaults), n_pos)
    req_pos = n_pos - n_pos_defaults
    has_varargs = fn.args.vararg is not None
    has_kwargs = fn.args.kwarg is not None
    kw_only = tuple(a.arg for a in fn.args.kwonlyargs)
    req_kw = frozenset(
        arg.arg for arg, dflt in zip(fn.args.kwonlyargs, fn.args.kw_defaults, strict=True) if dflt is None
    )
    all_kw = frozenset(n for n in pos_names if n not in pos_only) | frozenset(kw_only)
    return _ParsedContract(
        is_async=is_async,
        pos_params=pos_names,
        pos_only_params=pos_only,
        kw_only_params=frozenset(kw_only),
        required_pos_count=req_pos,
        max_pos_count=None if has_varargs else n_pos,
        required_kw_only=req_kw,
        all_kw_names=all_kw,
        has_varargs=has_varargs,
        has_kwargs=has_kwargs,
    )


def _parse_contract_signature(sig: str | None, *, rel_path: str = "", node_kind: str | None = None) -> _ParsedContract:
    if not sig or not sig.strip():
        return _ParsedContract(unparseable=True, reason="Thiếu chữ ký hàm")
    text = sig.strip()
    if rel_path.endswith((".py", ".pyi")) or re.match(r"^(?:async\s+)?def\s+", text):
        py = _parse_python_contract(text)
        if py is not None:
            return py
    is_async = bool(re.search(r"\basync\b", text.split("(", 1)[0]))
    open_idx = text.find("(")
    close_idx = text.rfind(")")
    if open_idx == -1 or close_idx <= open_idx:
        return _ParsedContract(is_async=is_async, unparseable=True, reason="Không tách được danh sách tham số")
    inner = text[open_idx + 1 : close_idx].strip()
    if not inner:
        return _ParsedContract(is_async=is_async, required_pos_count=0, max_pos_count=0)
    params = _split_csv_top_level(inner)
    pos_names: list[str] = []
    req = 0
    max_c = 0
    has_varargs = False
    has_kwargs = False
    for idx, raw in enumerate(params):
        p = raw.strip()
        if not p or p in ("/", "*"):
            continue
        if idx == 0 and (p in ("self", "cls", "this") or re.match(r"^(?:this|self|cls)\s*:", p)):
            continue
        if p.startswith("**"):
            has_kwargs = True
            continue
        if p.startswith(("...", "*")):
            has_varargs = True
            continue
        has_eq = "=" in p and "=>" not in p.split("=", 1)[0]
        lhs = p.split("=", 1)[0].split(":", 1)[0].strip()
        is_opt = has_eq or lhs.endswith("?")
        clean_name = lhs.rstrip("?").strip()
        if clean_name:
            pos_names.append(clean_name)
        if not is_opt:
            req += 1
        max_c += 1
    return _ParsedContract(
        is_async=is_async,
        pos_params=tuple(pos_names),
        required_pos_count=req,
        max_pos_count=None if has_varargs else max_c,
        all_kw_names=frozenset(pos_names),
        has_varargs=has_varargs,
        has_kwargs=has_kwargs,
    )


def _scan_python_call_sites(text: str, rel_path: str, target_names: set[str]) -> list[_CallSiteEvidence]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return []
    out: list[_CallSiteEvidence] = []

    def visit(node: ast.AST, enclosing: str | None, awaited: bool) -> None:
        cur_enc = enclosing
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            cur_enc = node.name
        if isinstance(node, ast.Await):
            visit(node.value, cur_enc, True)
            return
        if isinstance(node, ast.Call):
            callee_name = ""
            is_dyn = False
            dyn_reason: str | None = None
            if isinstance(node.func, ast.Name):
                callee_name = node.func.id
                if callee_name in ("getattr", "eval", "exec"):
                    is_dyn = True
                    dyn_reason = f"Lời gọi động {callee_name}()"
            elif isinstance(node.func, ast.Attribute):
                callee_name = node.func.attr
                if callee_name in ("apply", "call", "bind"):
                    is_dyn = True
                    dyn_reason = f"Lời gọi động .{callee_name}()"
            if callee_name in target_names:
                has_star = any(isinstance(a, ast.Starred) for a in node.args)
                pos_cnt = sum(1 for a in node.args if not isinstance(a, ast.Starred))
                kw_names = tuple(k.arg for k in node.keywords if k.arg is not None)
                has_kwstar = any(k.arg is None for k in node.keywords)
                out.append(_CallSiteEvidence(
                    caller_label=cur_enc,
                    caller_file=rel_path,
                    line=node.lineno,
                    target_name=callee_name,
                    positional_count=pos_cnt,
                    keyword_names=kw_names,
                    has_star_args=has_star,
                    has_double_star_kwargs=has_kwstar,
                    is_awaited=awaited,
                    is_dynamic_dispatch=is_dyn,
                    dynamic_reason=dyn_reason,
                ))
        for child in ast.iter_child_nodes(node):
            visit(child, cur_enc, False)

    visit(tree, None, False)
    return out


def _scan_js_ts_call_sites(text: str, rel_path: str, target_names: set[str]) -> list[_CallSiteEvidence]:
    if not text or not target_names:
        return []
    out: list[_CallSiteEvidence] = []
    pat = re.compile(
        r"(?P<await>\bawait\s+)?(?P<callee>[A-Za-z_$][\w$.]*)\s*\((?P<args>[^()\n]*)\)"
    )
    for idx, line_str in enumerate(text.splitlines(), start=1):
        for m in pat.finditer(line_str):
            full_callee = m.group("callee")
            short = full_callee.rsplit(".", 1)[-1]
            if short not in target_names:
                continue
            raw_args = m.group("args").strip()
            parts = _split_csv_top_level(raw_args) if raw_args else []
            has_spread = any(p.startswith("...") for p in parts)
            pos_cnt = sum(1 for p in parts if not p.startswith("..."))
            out.append(_CallSiteEvidence(
                caller_label=None,
                caller_file=rel_path,
                line=idx,
                target_name=short,
                positional_count=pos_cnt,
                has_star_args=has_spread,
                is_awaited=bool(m.group("await")),
            ))
    return out


def _scan_call_sites(text: str, rel_path: str, target_names: set[str]) -> list[_CallSiteEvidence]:
    if not text or not target_names:
        return []
    if rel_path.endswith((".py", ".pyi")):
        return _scan_python_call_sites(text, rel_path, target_names)
    return _scan_js_ts_call_sites(text, rel_path, target_names)


def _detect_dynamic_constructs(text: str, rel_path: str) -> list[dict[str, Any]]:
    """Nhận diện xuất khẩu động / spread / dispatch động để fail-closed (code-graph-rag #4063)."""
    if not text:
        return []
    findings: list[dict[str, Any]] = []
    if rel_path.endswith((".py", ".pyi")):
        try:
            tree = ast.parse(text)
        except SyntaxError:
            return []
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                if (
                    isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "__all__"
                    and node.func.attr in ("append", "extend", "insert")
                ):
                    findings.append({
                        "file": rel_path,
                        "line": node.lineno,
                        "symbol": "__all__",
                        "kind": "dynamic_export_unknown",
                        "fail_closed": True,
                        "status": "uncertain",
                        "detail": f"Xuất khẩu động `__all__.{node.func.attr}(...)` không xác định tĩnh được hợp đồng (fail-closed).",
                    })
            elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id == "__all__":
                findings.append({
                    "file": rel_path,
                    "line": node.lineno,
                    "symbol": "__all__",
                    "kind": "dynamic_export_unknown",
                    "fail_closed": True,
                    "status": "uncertain",
                    "detail": "Xuất khẩu động `__all__ += ...` không xác định tĩnh được hợp đồng (fail-closed).",
                })
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("eval", "exec"):
                findings.append({
                    "file": rel_path,
                    "line": node.lineno,
                    "symbol": node.func.id,
                    "kind": "dynamic_export_unknown",
                    "fail_closed": True,
                    "status": "uncertain",
                    "detail": f"Thực thi động `{node.func.id}(...)` (fail-closed).",
                })
        return findings

    if rel_path.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")):
        for idx, ln in enumerate(text.splitlines(), start=1):
            if re.search(r"\b(?:module\.exports\s*\[|Object\.assign\s*\(\s*(?:module\.)?exports|Reflect\.apply\s*\(|new\s+Function\s*\()", ln):
                findings.append({
                    "file": rel_path,
                    "line": idx,
                    "symbol": rel_path,
                    "kind": "dynamic_export_unknown",
                    "fail_closed": True,
                    "status": "uncertain",
                    "detail": "Xuất khẩu hoặc gọi hàm động JS/TS (fail-closed).",
                })
    return findings


def _check_call_against_contract(
    call: _CallSiteEvidence,
    old_c: _ParsedContract,
    new_c: _ParsedContract,
) -> tuple[str | None, str | None, bool]:
    if call.has_star_args or call.has_double_star_kwargs or call.is_dynamic_dispatch:
        return "spread_unknown", call.dynamic_reason or "Điểm gọi dùng spread/đối số động (*args/**kwargs/...args); không khẳng định an toàn.", True
    if new_c.has_varargs or new_c.has_kwargs:
        return "spread_unknown", "Chữ ký mới dùng variadic (*args/**kwargs/...args); cần rà soát thủ công.", True
    if old_c.is_async != new_c.is_async:
        if new_c.is_async and not call.is_awaited:
            return "async_changed", "Hàm chuyển sang async nhưng điểm gọi chưa dùng await.", False
        if not new_c.is_async and call.is_awaited:
            return "async_changed", "Hàm chuyển sang đồng bộ nhưng điểm gọi vẫn dùng await.", False
        return "async_changed", "Thay đổi trạng thái async/sync của chữ ký.", False
    for kw in call.keyword_names:
        if kw in new_c.pos_only_params:
            return "keyword_changed", f"Tham số `{kw}` là positional-only trong chữ ký mới.", False
        if kw not in new_c.all_kw_names:
            return "keyword_changed", f"Tham số keyword `{kw}` không tồn tại trong chữ ký mới.", False
    if new_c.max_pos_count is not None and call.positional_count > new_c.max_pos_count:
        return "arity_required_added", f"Truyền {call.positional_count} đối số vị trí, vượt tối đa {new_c.max_pos_count}.", False
    covered_kw_in_pos = sum(1 for kw in call.keyword_names if kw in new_c.pos_params and kw not in new_c.pos_only_params)
    if call.positional_count + covered_kw_in_pos < new_c.required_pos_count:
        return (
            "arity_required_added",
            f"Truyền {call.positional_count + covered_kw_in_pos} đối số, thiếu tham số bắt buộc (cần tối thiểu {new_c.required_pos_count}).",
            False,
        )
    missing_kw = sorted(new_c.required_kw_only - set(call.keyword_names))
    if missing_kw:
        return "keyword_changed", f"Thiếu tham số keyword-only bắt buộc: {', '.join(missing_kw)}.", False
    return None, None, False


def _assess_signature_contract(
    old_s: SymbolSnap,
    new_s: SymbolSnap,
    callers: list[CallerSnap],
    *,
    root: Path | None,
    file_texts: dict[str, str] | None,
    source: SourcePolicy | None,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    old_c = _parse_contract_signature(old_s.signature, rel_path=old_s.file, node_kind=old_s.kind)
    new_c = _parse_contract_signature(new_s.signature, rel_path=new_s.file, node_kind=new_s.kind)
    if old_c.unparseable or new_c.unparseable:
        reason = new_c.reason or old_c.reason or "Không phân tích được chữ ký hàm (fail-closed uncertain)."
        item: dict[str, Any] = {
            "node_id": new_s.node_id,
            "label": new_s.label,
            "qualified_name": new_s.qualified_name,
            "file": new_s.file,
            "line_start": new_s.line_start,
            "old_signature": old_s.signature,
            "new_signature": new_s.signature,
            "breaking_kind": "unparseable_signature",
            "fail_closed": True,
            "contract_status": "uncertain",
            "reason": reason,
            "affected_callers": [],
        }
        return item, [], True

    fail_closed = False
    breaking_kind: str | None = None
    affected: list[dict[str, Any]] = []
    reasons: list[str] = []

    if new_c.has_varargs or new_c.has_kwargs:
        fail_closed = True
        breaking_kind = "spread_unknown"
        reasons.append("Chữ ký mới chứa *args/**kwargs/...args (fail-closed uncertain).")
    elif old_c.is_async != new_c.is_async:
        breaking_kind = "async_changed"
        reasons.append("Thay đổi tính chất async/sync của chữ ký.")

    seen_callers: set[tuple[str, int | None]] = set()
    for caller in callers:
        if source is not None and caller.caller_file and not source.allows(caller.caller_file):
            continue
        c_text = _read_file_text(caller.caller_file, root, file_texts, source=source)
        sites = _scan_call_sites(c_text, caller.caller_file, {new_s.label, old_s.label}) if c_text else []
        matched = [st for st in sites if caller.line is None or abs(st.line - caller.line) <= 1] or sites
        if matched:
            for st in matched:
                if (caller.caller_id, st.line) in seen_callers:
                    continue
                seen_callers.add((caller.caller_id, st.line))
                b_kind, b_reason, is_fc = _check_call_against_contract(st, old_c, new_c)
                if is_fc:
                    fail_closed = True
                if b_kind is not None:
                    if breaking_kind is None or (breaking_kind == "spread_unknown" and not is_fc):
                        breaking_kind = b_kind
                    if b_reason:
                        reasons.append(b_reason)
                    affected.append({
                        "symbol_id": new_s.node_id,
                        "symbol_label": new_s.label,
                        "file": new_s.file,
                        "line": new_s.line_start,
                        "caller_id": caller.caller_id,
                        "caller_label": caller.caller_label,
                        "caller_file": caller.caller_file,
                        "caller_line": st.line,
                        "snapshot_side": "base",
                        "caller_still_exists": True,
                        "target_removed": False,
                        "evidence": {"file": caller.caller_file, "line": st.line, "label": f"{caller.caller_label} -> {new_s.label}"},
                    })
        elif not old_c.unparseable and not new_c.unparseable and new_c.required_pos_count > old_c.required_pos_count:
            breaking_kind = breaking_kind or "arity_required_added"
            reasons.append(f"Tăng số tham số bắt buộc ({old_c.required_pos_count} -> {new_c.required_pos_count}).")
            affected.append({
                "symbol_id": new_s.node_id,
                "symbol_label": new_s.label,
                "file": new_s.file,
                "line": new_s.line_start,
                "caller_id": caller.caller_id,
                "caller_label": caller.caller_label,
                "caller_file": caller.caller_file,
                "caller_line": caller.line,
                "snapshot_side": "base",
                "caller_still_exists": True,
                "target_removed": False,
                "evidence": {"file": caller.caller_file, "line": caller.line or 1, "label": f"{caller.caller_label} -> {new_s.label}"},
            })

    if breaking_kind is None and old_c.unparseable is False and new_c.unparseable is False:
        if new_c.required_pos_count > old_c.required_pos_count and not callers:
            # No known callers broke, still record contract status cleanly
            contract_status = "compatible"
        else:
            contract_status = "compatible"
    elif fail_closed:
        contract_status = "uncertain"
    else:
        contract_status = "breaking"

    item = {
        "node_id": new_s.node_id,
        "label": new_s.label,
        "qualified_name": new_s.qualified_name,
        "file": new_s.file,
        "line_start": new_s.line_start,
        "old_signature": old_s.signature,
        "new_signature": new_s.signature,
        "breaking_kind": breaking_kind,
        "fail_closed": fail_closed,
        "contract_status": contract_status,
        "reason": "; ".join(dict.fromkeys(reasons)) if reasons else None,
        "affected_callers": affected,
    }
    return item, affected, fail_closed


def _make_caller_snap_dict(
    caller: CallerSnap,
    *,
    target_line: int | None,
    caller_still_exists: bool,
    target_removed: bool,
    pure_deletion: bool,
) -> dict[str, Any]:
    return {
        "symbol_id": caller.target_id,
        "symbol_label": caller.target_label,
        "file": caller.target_file,
        "line": target_line,
        "caller_id": caller.caller_id,
        "caller_label": caller.caller_label,
        "caller_file": caller.caller_file,
        "caller_line": caller.line,
        "snapshot_side": "base",
        "caller_still_exists": caller_still_exists,
        "target_removed": target_removed,
        "pure_deletion": pure_deletion,
        "evidence": {
            "file": caller.caller_file,
            "line": caller.line or 1,
            "label": f"{caller.caller_label} -> {caller.target_label}",
        },
    }


def _diff_signatures(
    rel: str,
    bef: FileSnapshot,
    aft: FileSnapshot,
    after: dict[str, FileSnapshot],
    after_conn: sqlite3.Connection | None,
    delta: StructuralDelta,
    *,
    root: Path | None,
    file_texts: dict[str, str] | None,
    source: SourcePolicy | None,
) -> None:
    bef_syms, aft_syms = bef.symbols, aft.symbols
    for nid in sorted(set(bef_syms) & set(aft_syms)):
        old_s, new_s = bef_syms[nid], aft_syms[nid]
        old_sig, new_sig = _norm_sig(old_s.signature), _norm_sig(new_s.signature)
        if not (old_sig and new_sig and old_sig != new_sig):
            continue
        delta.signature_changes.append({
            "node_id": nid,
            "label": new_s.label,
            "qualified_name": new_s.qualified_name,
            "file": rel,
            "line_start": new_s.line_start,
            "old_signature": old_s.signature,
            "new_signature": new_s.signature,
        })
        rel_callers = [c for c in bef.incoming_callers if c.target_id == nid]
        for ac in aft.incoming_callers:
            if ac.target_id == nid and all(c.caller_id != ac.caller_id for c in rel_callers):
                rel_callers.append(ac)
        live_callers = [
            c for c in rel_callers
            if _caller_still_exists(
                c.caller_id, c.caller_file, after, after_conn,
                caller_label=c.caller_label, root=root, file_texts=file_texts, source=source,
            )
        ]
        sig_item, affected_snaps, is_fc = _assess_signature_contract(
            old_s, new_s, live_callers, root=root, file_texts=file_texts, source=source,
        )
        delta.signature_diff.append(sig_item)
        delta.caller_snapshots.extend(affected_snaps)
        if is_fc:
            delta.fail_closed = True
            delta.uncertain_contracts.append({
                "file": rel,
                "line": new_s.line_start,
                "symbol": new_s.label,
                "kind": sig_item["breaking_kind"],
                "fail_closed": True,
                "status": "uncertain",
                "detail": sig_item.get("reason") or "Chữ ký dùng cú pháp động (fail-closed).",
            })


def _diff_removed_callers(
    rel: str,
    bef: FileSnapshot,
    aft: FileSnapshot,
    removed_ids: set[str],
    renamed_map: dict[str, SymbolSnap],
    is_pure_del: bool,
    after: dict[str, FileSnapshot],
    after_conn: sqlite3.Connection | None,
    delta: StructuralDelta,
    source_text: str,
    *,
    root: Path | None,
    file_texts: dict[str, str] | None,
    source: SourcePolicy | None,
) -> None:
    bef_syms = bef.symbols
    aft_labels = {s.label for s in aft.symbols.values()}
    aft_caller_pairs = {(c.caller_id, c.target_id) for c in aft.incoming_callers}
    seen_dangling: set[tuple[str, str]] = set()
    removed_callers_by_target: dict[str, list[dict[str, Any]]] = {}

    for caller in bef.incoming_callers:
        if caller.target_id not in removed_ids and caller.target_id not in renamed_map:
            continue
        if source is not None and caller.caller_file and not source.allows(caller.caller_file):
            continue
        if (caller.caller_id, caller.target_id) in seen_dangling:
            continue
        still_exists = _caller_still_exists(
            caller.caller_id, caller.caller_file, after, after_conn,
            caller_label=caller.caller_label, root=root, file_texts=file_texts, source=source,
        )
        t_line = bef_syms[caller.target_id].line_start if caller.target_id in bef_syms else None
        if not still_exists:
            delta.caller_snapshots.append(_make_caller_snap_dict(
                caller, target_line=t_line, caller_still_exists=False,
                target_removed=caller.target_id in removed_ids, pure_deletion=is_pure_del,
            ))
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
        caller_head_text = _read_file_text(caller.caller_file, root, file_texts, source=source)
        if caller_head_text and caller.target_id in removed_ids:
            rem_sites = _scan_call_sites(caller_head_text, caller.caller_file, {caller.target_label})
            if not any(s.caller_label is None or s.caller_label == caller.caller_label for s in rem_sites):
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
        csnap = _make_caller_snap_dict(
            caller, target_line=t_line, caller_still_exists=True,
            target_removed=caller.target_id in removed_ids, pure_deletion=is_pure_del,
        )
        delta.caller_snapshots.append(csnap)
        if caller.target_id in removed_ids:
            removed_callers_by_target.setdefault(caller.target_id, []).append(csnap)

    for tid, snaps in removed_callers_by_target.items():
        old_s = bef_syms[tid]
        delta.signature_diff.append({
            "node_id": old_s.node_id,
            "label": old_s.label,
            "qualified_name": old_s.qualified_name,
            "file": rel,
            "line_start": old_s.line_start,
            "old_signature": old_s.signature,
            "new_signature": None,
            "breaking_kind": "removed",
            "fail_closed": False,
            "contract_status": "breaking",
            "reason": f"Ký hiệu `{old_s.label}` đã bị xóa nhưng còn {len(snaps)} caller.",
            "affected_callers": snaps,
        })


def _diff_single_file(
    rel: str,
    bef: FileSnapshot,
    aft: FileSnapshot,
    after: dict[str, FileSnapshot],
    after_conn: sqlite3.Connection | None,
    delta: StructuralDelta,
    source_text: str,
    *,
    root: Path | None = None,
    file_texts: dict[str, str] | None = None,
    source: SourcePolicy | None = None,
    pure_deletion_files: set[str] | None = None,
) -> None:
    if source is not None and not source.allows(rel):
        return
    if bef.exists_in_db and not aft.exists_in_db:
        for imp in bef.incoming_importers:
            if source is not None and not source.allows(imp.importer_file):
                continue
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

    is_pure_del = (
        bool(pure_deletion_files and rel in pure_deletion_files)
        or (bef.exists_in_db and not aft.exists_in_db)
        or (bool(removed_ids) and not added_list)
    )
    _diff_signatures(
        rel, bef, aft, after, after_conn, delta,
        root=root, file_texts=file_texts, source=source,
    )
    _diff_removed_callers(
        rel, bef, aft, removed_ids, renamed_map, is_pure_del, after, after_conn,
        delta, source_text, root=root, file_texts=file_texts, source=source,
    )

    for dyn in _detect_dynamic_constructs(source_text, rel):
        delta.fail_closed = True
        delta.uncertain_contracts.append(dyn)
        delta.signature_diff.append({
            "node_id": f"{rel}::{dyn['symbol']}",
            "label": str(dyn["symbol"]),
            "qualified_name": f"{rel}::{dyn['symbol']}",
            "file": rel,
            "line_start": dyn.get("line"),
            "old_signature": None,
            "new_signature": None,
            "breaking_kind": str(dyn["kind"]),
            "fail_closed": True,
            "contract_status": "uncertain",
            "reason": str(dyn["detail"]),
            "affected_callers": [],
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
    source: SourcePolicy | None = None,
    pure_deletion_files: set[str] | None = None,
) -> StructuralDelta:
    """Compute a deterministic StructuralDelta between before/after snapshots."""
    t0 = time.perf_counter()
    touched = sorted({p for p in touched_paths if p} | set(before) | set(after))
    if source is not None:
        touched = [p for p in touched if source.allows(p)]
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
            _read_file_text(rel, root, file_texts, source=source),
            root=root,
            file_texts=file_texts,
            source=source,
            pure_deletion_files=pure_deletion_files,
        )

    # Import cycle delta (only newly introduced cycles)
    if after_cycles is None and after_conn is not None and before_cycles is not None:
        after_cycles = import_cycles(after_conn)["cycles"]
    if before_cycles is not None and after_cycles is not None:
        before_sets = {frozenset(c.get("files", [])) for c in before_cycles}
        for cyc in after_cycles:
            files = list(cyc.get("files", []))
            if source is not None and not all(source.allows(str(f)) for f in files):
                continue
            if files and frozenset(files) not in before_sets:
                delta.new_import_cycles.append({"files": files, "size": int(cyc.get("size", len(files)))})

    delta.elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return delta


def fallback_live_delta(
    conn: sqlite3.Connection,
    changes: Iterable[FileChange],
    *,
    source: SourcePolicy | None = None,
) -> StructuralDelta:
    """Build a read-only StructuralDelta from current DB error/unresolved/cycle state when no pre-refresh snapshot exists."""
    t0 = time.perf_counter()
    ranges = {f.path: f.ranges for f in changes if f.path and (source is None or source.allows(f.path))}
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
        if source is not None and not all(source.allows(str(f)) for f in files):
            continue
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


_GIT_MISSING_STDERR_HINTS = (
    "does not exist in",
    "exists on disk, but not in",
    "path '",
)


def _git_show_checked(root: Path, ref: str, rel_path: str) -> tuple[bytes | None, str | None]:
    """Đọc blob từ Git; phân biệt tệp chưa tồn tại ở ref (`(None, None)`) vs lỗi/timeout Git (`(None, err)`)."""
    if not rel_path or "\0" in rel_path:
        return None, None
    if not _SAFE_GIT_REF_RE.fullmatch(ref):
        return None, f"Tham chiếu Git không hợp lệ: {ref!r}"
    if not (Path(root) / ".git").exists():
        return None, "Không phải kho Git."
    try:
        out = run_captured(
            safe_git_cmd("show", f"{ref}:{rel_path}"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        return None, f"Lỗi/timeout khi chạy git show {ref}:{rel_path}: {type(exc).__name__}"
    if out.returncode == 0:
        return out.stdout, None
    stderr_txt = out.stderr.decode("utf-8", "replace").strip().lower()
    if any(hint in stderr_txt for hint in _GIT_MISSING_STDERR_HINTS):
        return None, None
    return None, f"git show thất bại cho {ref}:{rel_path}: {stderr_txt or f'exit {out.returncode}'}"


def _git_show_bytes(root: Path, ref: str, rel_path: str) -> bytes | None:
    data, _err = _git_show_checked(root, ref, rel_path)
    return data


_MAX_BATCH_BLOB_BYTES = 2 * 1024 * 1024


def _parse_cat_file_batch_bytes(raw: bytes, rel_paths: list[str]) -> dict[str, bytes]:
    """Parse binary-safe `git cat-file --batch` stdout into `{rel_path: blob_bytes}`."""
    out: dict[str, bytes] = {}
    pos = 0
    total = len(raw)
    for rel in rel_paths:
        if pos >= total:
            break
        nl = raw.find(b"\n", pos)
        if nl < 0:
            break
        header = raw[pos:nl].rstrip(b"\r").decode("utf-8", "replace")
        pos = nl + 1
        parts = header.split(" ")
        if len(parts) < 3 or not parts[-1].isdigit():
            continue
        obj_type = parts[-2]
        size = int(parts[-1])
        end = pos + size
        if end > total:
            break
        if obj_type == "blob" and size <= _MAX_BATCH_BLOB_BYTES:
            out[rel] = raw[pos:end]
        pos = end + (1 if end < total and raw[end : end + 1] == b"\n" else 0)
    return out


def git_show_batch_checked(
    root: Path,
    ref: str,
    rel_paths: Iterable[str],
) -> tuple[dict[str, bytes], str | None]:
    """Đọc hàng loạt blob tại `ref` bằng 1 tiến trình `git cat-file --batch` (fail-closed khi Git lỗi)."""
    clean_paths = list(
        dict.fromkeys(p for p in rel_paths if p and "\0" not in p and "\n" not in p and "\r" not in p)
    )
    if not clean_paths:
        return {}, None
    if not _SAFE_GIT_REF_RE.fullmatch(ref):
        return {}, f"Tham chiếu Git không hợp lệ: {ref!r}"
    if not (Path(root) / ".git").exists():
        return {}, "Không phải kho Git."
    if len(clean_paths) == 1:
        raw_one, err_one = _git_show_checked(root, ref, clean_paths[0])
        if err_one is not None:
            return {}, err_one
        return ({clean_paths[0]: raw_one} if raw_one is not None else {}), None
    stdin_bytes = "".join(f"{ref}:{p}\n" for p in clean_paths).encode("utf-8")
    try:
        out = run_captured(
            safe_git_cmd("cat-file", "--batch", config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=20,
            input_bytes=stdin_bytes,
        )
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        return {}, f"Lỗi/timeout khi chạy git show (cat-file --batch) tại {ref}: {type(exc).__name__}"
    if out.returncode != 0:
        stderr_txt = out.stderr.decode("utf-8", "replace").strip()
        return {}, f"git show (cat-file --batch) thất bại tại {ref}: {stderr_txt or f'exit {out.returncode}'}"
    return _parse_cat_file_batch_bytes(out.stdout, clean_paths), None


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


_DIFF_HUNK_HEADER_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$")
_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{40,64}$")
_CODE_EXTS = frozenset({".py", ".pyi", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".cs", ".dart"})


def is_safe_git_ref(ref: str | None) -> bool:
    if not isinstance(ref, str) or not ref:
        return False
    if "\0" in ref or "\n" in ref or "\r" in ref:
        return False
    if ref.startswith("-") or ".." in ref or ":" in ref:
        return False
    return bool(_SAFE_GIT_REF_RE.fullmatch(ref))


def resolve_git_sha(root: Path, ref: str = "HEAD") -> str | None:
    """Phân giải an toàn ref Git sang commit SHA 40-64 ký tự hex (chỉ đọc)."""
    if not is_safe_git_ref(ref) or not (Path(root) / ".git").exists():
        return None
    try:
        out = run_captured(
            safe_git_cmd("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    sha = out.stdout.decode("utf-8", "replace").strip()
    return sha if _HEX_SHA_RE.fullmatch(sha) else None


def git_ls_tree_files(root: Path, ref: str) -> list[str] | None:
    if not is_safe_git_ref(ref) or not (Path(root) / ".git").exists():
        return None
    try:
        out = run_captured(
            safe_git_cmd("ls-tree", "-r", "--name-only", "-z", ref, "--"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    return sorted(p for p in out.stdout.decode("utf-8", "replace").split("\0") if p)


def _parse_diff_hunks_text(
    raw_diff: str,
    base_sha: str,
    head_sha: str | None,
    source: SourcePolicy | None,
) -> tuple[list[dict[str, Any]], set[str], set[str]]:
    hunks: list[dict[str, Any]] = []
    touched: set[str] = set()
    file_stats: dict[str, list[int]] = {}
    cur_file = ""
    cur_status = "M"
    hunk_idx = 0
    cur_hunk: dict[str, Any] | None = None
    hunk_body: list[str] = []

    def flush_hunk() -> None:
        nonlocal cur_hunk, hunk_body
        if cur_hunk is None:
            return
        body_text = "\n".join(hunk_body)
        cur_hunk["hunk_digest"] = hashlib.sha256(body_text.encode("utf-8", "replace")).hexdigest()
        hunks.append(cur_hunk)
        cur_hunk = None
        hunk_body = []

    for line in raw_diff.split("\n"):
        if line.startswith("diff --git "):
            flush_hunk()
            parts = line[len("diff --git ") :].split(" ", 1)
            cur_file = _normalize_rel_file(parts[1] if len(parts) == 2 else parts[0])
            cur_status = "M"
            hunk_idx = 0
            continue
        if line.startswith(("deleted file mode", "new file mode", "rename to ", "+++ ", "--- ")):
            cur_file, cur_status = _update_diff_header_meta(line, cur_file, cur_status)
            continue
        m = _DIFF_HUNK_HEADER_RE.match(line)
        if m and cur_file:
            if source is not None and not source.allows(cur_file):
                continue
            flush_hunk()
            touched.add(cur_file)
            file_stats.setdefault(cur_file, [0, 0])
            hunk_idx += 1
            cur_hunk = {
                "file": cur_file,
                "status": cur_status,
                "base_sha": base_sha,
                "head_sha": head_sha,
                "hunk_index": hunk_idx,
                "old_start": int(m.group(1)),
                "old_lines": int(m.group(2)) if m.group(2) is not None else 1,
                "new_start": int(m.group(3)),
                "new_lines": int(m.group(4)) if m.group(4) is not None else 1,
                "added_lines": 0,
                "removed_lines": 0,
                "header": line,
            }
            continue
        if cur_hunk is not None and line[:1] in ("+", "-"):
            idx_stat = 0 if line[0] == "+" else 1
            key_stat = "added_lines" if idx_stat == 0 else "removed_lines"
            cur_hunk[key_stat] += 1
            file_stats[cur_file][idx_stat] += 1
            hunk_body.append(line)

    flush_hunk()
    pure_deletions = {rel for rel, (a_cnt, r_cnt) in file_stats.items() if r_cnt > 0 and a_cnt == 0}
    return hunks, touched, pure_deletions


def _update_diff_header_meta(line: str, cur_file: str, cur_status: str) -> tuple[str, str]:
    if line.startswith("deleted file mode"):
        return cur_file, "D"
    if line.startswith("new file mode"):
        return cur_file, "A"
    if line.startswith("rename to "):
        return _normalize_rel_file(line[len("rename to ") :]), "R"
    if line.startswith("+++ ") and not line.startswith("+++ /dev/null"):
        cand = _normalize_rel_file(line[4:].split("\t", 1)[0])
        return (cand or cur_file), cur_status
    if line.startswith("--- ") and cur_status == "D":
        cand = _normalize_rel_file(line[4:].split("\t", 1)[0])
        return (cand or cur_file), cur_status
    return cur_file, cur_status


def collect_git_diff_hunks_checked(
    root: Path,
    base_sha: str,
    head_sha: str | None = None,
    *,
    files: list[str] | None = None,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], set[str], set[str], str | None]:
    """Thu thập danh sách hunk hai phía từ Git và trả kèm lỗi thực thi Git (nếu có) để fail-closed."""
    if not is_safe_git_ref(base_sha):
        return [], set(), set(), f"Tham chiếu base không hợp lệ: {base_sha!r}"
    if head_sha is not None and not is_safe_git_ref(head_sha):
        return [], set(), set(), f"Tham chiếu head không hợp lệ: {head_sha!r}"
    cmd_args: list[str] = ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-prefix", "-M", "--relative", base_sha]
    if head_sha is not None:
        cmd_args.append(head_sha)
    cmd_args.append("--")
    if files:
        cmd_args.extend(f for f in (_normalize_rel_file(x) for x in files) if f)
    try:
        out = run_captured(
            safe_git_cmd(*cmd_args, config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        return [], set(), set(), f"Lỗi/timeout khi chạy git diff: {type(exc).__name__}"
    if out.returncode != 0:
        err_detail = out.stderr.decode("utf-8", "replace").strip()
        return [], set(), set(), f"git diff thất bại (exit {out.returncode}): {err_detail or 'unknown error'}"
    hunks, touched, pure_del = _parse_diff_hunks_text(out.stdout.decode("utf-8", "replace"), base_sha, head_sha, source)
    return hunks, touched, pure_del, None


def collect_git_diff_hunks(
    root: Path,
    base_sha: str,
    head_sha: str | None = None,
    *,
    files: list[str] | None = None,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], set[str], set[str]]:
    """Thu thập danh sách hunk hai phía (kể cả xóa thuần `added_lines == 0` / tệp bị xóa) từ Git."""
    hunks, touched, pure_del, _err = collect_git_diff_hunks_checked(
        root, base_sha, head_sha, files=files, source=source,
    )
    return hunks, touched, pure_del


def _build_source_snapshot(
    rel: str,
    text: str | None,
    *,
    conn: sqlite3.Connection | None = None,
) -> FileSnapshot:
    if text is None:
        return FileSnapshot(rel_path=rel, exists_in_db=False)
    snap = FileSnapshot(rel_path=rel, exists_in_db=True)
    raw_bytes = text.encode("utf-8", "replace")
    spans = bytes_spans(raw_bytes, rel)
    if spans is None:
        return snap
    db_id_by_key: dict[tuple[str, str], str] = {}
    if conn is not None:
        try:
            for r in conn.execute(
                "SELECT n.nhan, n.loai_nut, n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ?",
                (rel,),
            ):
                db_id_by_key[(str(r[0]), str(r[1]))] = str(r[2])
        except sqlite3.Error:
            pass
    for sp in spans:
        nid = db_id_by_key.get((sp.name, sp.kind), f"{rel}::{sp.name}#{sp.kind}")
        fp = _symbol_fingerprint(sp.kind, sp.signature, sp.start, sp.end, [])
        snap.symbols[nid] = SymbolSnap(
            node_id=nid,
            label=sp.name,
            qualified_name=sp.name,
            kind=sp.kind,
            file=rel,
            line_start=sp.start,
            line_end=sp.end,
            signature=sp.signature,
            fingerprint=fp,
        )
    return snap


def _collect_base_callers_from_texts(
    base_snaps: dict[str, FileSnapshot],
    base_texts: dict[str, str],
    conn: sqlite3.Connection | None,
) -> None:
    """Bổ sung caller phía base từ cả DB lẫn quét mã nguồn phía base (chống sót khi DB đã refresh sang head)."""
    target_by_label: dict[str, list[SymbolSnap]] = {}
    for snap in base_snaps.values():
        for sym in snap.symbols.values():
            target_by_label.setdefault(sym.label, []).append(sym)
    if not target_by_label:
        return

    seen_edges: set[tuple[str, str, str, int | None]] = set()
    if conn is not None:
        db_snaps = capture_file_snapshots(conn, list(base_snaps))
        for rel, dsnap in db_snaps.items():
            for c in dsnap.incoming_callers:
                target_nid = c.target_id
                if target_nid not in base_snaps[rel].symbols:
                    matched = [s for s in base_snaps[rel].symbols.values() if s.label == c.target_label]
                    if not matched:
                        continue
                    target_nid = matched[0].node_id
                key = (c.caller_file, c.caller_label, target_nid, c.line)
                if key not in seen_edges:
                    seen_edges.add(key)
                    base_snaps[rel].incoming_callers.append(
                        CallerSnap(
                            caller_id=c.caller_id,
                            caller_label=c.caller_label,
                            caller_file=c.caller_file,
                            line=c.line,
                            target_id=target_nid,
                            target_label=c.target_label,
                            target_file=rel,
                        )
                    )

    target_names = set(target_by_label)
    for caller_rel, caller_text in base_texts.items():
        if Path(caller_rel).suffix.lower() not in _CODE_EXTS:
            continue
        sites = _scan_call_sites(caller_text, caller_rel, target_names)
        for st in sites:
            for tgt in target_by_label.get(st.target_name, []):
                if tgt.file == caller_rel and st.caller_label == tgt.label:
                    continue
                caller_lbl = st.caller_label or "<module>"
                caller_id = f"{caller_rel}::{caller_lbl}#function"
                key = (caller_rel, caller_lbl, tgt.node_id, st.line)
                if any(
                    ex.caller_file == caller_rel and ex.target_id == tgt.node_id and ex.line == st.line
                    for ex in base_snaps[tgt.file].incoming_callers
                ):
                    continue
                if key not in seen_edges:
                    seen_edges.add(key)
                    base_snaps[tgt.file].incoming_callers.append(
                        CallerSnap(
                            caller_id=caller_id,
                            caller_label=caller_lbl,
                            caller_file=caller_rel,
                            line=st.line,
                            target_id=tgt.node_id,
                            target_label=tgt.label,
                            target_file=tgt.file,
                        )
                    )


def _resolve_base_head_shas(
    root_path: Path,
    has_git: bool,
    base_ref: str | None,
    head_ref: str | None,
) -> tuple[str | None, str | None, str | None]:
    base_sha: str | None = None
    head_sha: str | None = None
    if base_ref is not None or has_git:
        eff_base = base_ref or "HEAD"
        if not is_safe_git_ref(eff_base):
            return None, None, f"Tham chiếu base không hợp lệ: {eff_base!r}"
        base_sha = resolve_git_sha(root_path, eff_base)
        if base_sha is None:
            return None, None, f"Thiếu commit base ({eff_base}) hoặc lỗi git rev-parse; không tự gán delta bằng 0."
    if head_ref is not None and head_ref not in ("working_tree", "worktree", "INDEX"):
        if not is_safe_git_ref(head_ref):
            return base_sha, None, f"Tham chiếu head không hợp lệ: {head_ref!r}"
        head_sha = resolve_git_sha(root_path, head_ref)
        if head_sha is None:
            return base_sha, None, f"Thiếu commit head ({head_ref}); không tự gán delta bằng 0."
    return base_sha, head_sha, None


def _load_contract_snapshots(
    conn: sqlite3.Connection,
    root_path: Path,
    touched: list[str],
    base_all_files: set[str],
    *,
    base_sha: str | None,
    head_sha: str | None,
    before_snapshots: dict[str, FileSnapshot] | None,
    source: SourcePolicy | None,
) -> tuple[dict[str, FileSnapshot], dict[str, FileSnapshot], dict[str, str], str | None]:
    base_texts: dict[str, str] = {}
    head_texts: dict[str, str] = {}
    head_snaps: dict[str, FileSnapshot] = {}

    if before_snapshots is not None:
        base_snaps = dict(before_snapshots)
    elif base_sha is not None:
        base_list = sorted(base_all_files)[:300]
        raw_base_map, err_b = git_show_batch_checked(root_path, base_sha, base_list)
        if err_b is not None:
            return {}, {}, {}, err_b
        for rel, raw_b in raw_base_map.items():
            base_texts[rel] = raw_b.decode("utf-8", "replace")
        base_snaps = {
            rel: (_build_source_snapshot(rel, base_texts[rel], conn=conn) if rel in base_texts else FileSnapshot(rel_path=rel))
            for rel in touched
        }
        _collect_base_callers_from_texts(base_snaps, base_texts, conn)
    else:
        base_snaps = capture_file_snapshots(conn, touched)

    head_list = sorted(base_all_files | set(touched))[:300]
    if head_sha is not None:
        raw_head_map, err_h = git_show_batch_checked(root_path, head_sha, head_list)
        if err_h is not None:
            return {}, {}, {}, err_h
        for rel, raw_h in raw_head_map.items():
            head_texts[rel] = raw_h.decode("utf-8", "replace")
    else:
        canonical_root = root_path.resolve(strict=False)
        verified_dirs: set[Path] = set()
        for rel in head_list:
            txt = _read_file_text(
                rel,
                root_path,
                None,
                source=source,
                canonical_root=canonical_root,
                verified_dirs=verified_dirs,
            )
            if txt:
                head_texts[rel] = txt
    for rel in head_list:
        if rel in touched:
            head_snaps[rel] = _build_source_snapshot(rel, head_texts.get(rel), conn=conn)
    return base_snaps, head_snaps, head_texts, None


def _incomparable_contract_result(
    base_sha: str | None,
    head_sha: str | None,
    reason: str,
) -> dict[str, Any]:
    return {
        "base_sha": base_sha,
        "head_sha": head_sha,
        "comparable": False,
        "missing_sides_reason": reason,
        "hunks": [],
        "delta": StructuralDelta().to_dict(),
    }


def analyze_contract_delta(
    conn: sqlite3.Connection,
    root: Path,
    *,
    files: list[str] | None = None,
    base_ref: str | None = None,
    head_ref: str | None = None,
    before_snapshots: dict[str, FileSnapshot] | None = None,
    db_path: Path | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any] | None:
    """So sánh hợp đồng hai phía (base vs head) kèm hunk, caller phía base và fail-closed động.

    Trả `None` khi là fixture thuần DB không có Git và không có tệp trên đĩa (giữ fallback_live_delta).
    """
    root_path = Path(root)
    has_git = (root_path / ".git").exists()
    if before_snapshots is None and not has_git and not _repo_has_disk_files(root_path, conn):
        return None

    base_sha, head_sha, err_reason = _resolve_base_head_shas(root_path, has_git, base_ref, head_ref)
    if err_reason is not None:
        return _incomparable_contract_result(base_sha, head_sha, err_reason)

    hunks: list[dict[str, Any]] = []
    hunk_touched: set[str] = set()
    pure_del_files: set[str] = set()
    if base_sha is not None:
        hunks, hunk_touched, pure_del_files, diff_err = collect_git_diff_hunks_checked(
            root_path, base_sha, head_sha, files=files, source=source,
        )
        if diff_err is not None:
            return _incomparable_contract_result(base_sha, head_sha, diff_err)

    raw_touched = sorted({_normalize_rel_file(f) for f in files if _normalize_rel_file(f)}) if files is not None else sorted(hunk_touched)
    touched = [p for p in raw_touched if source is None or source.allows(p)]

    if not touched and before_snapshots is None:
        return {
            "base_sha": base_sha,
            "head_sha": head_sha,
            "comparable": True,
            "missing_sides_reason": None,
            "hunks": hunks,
            "delta": StructuralDelta(hunks=hunks).to_dict(),
        }

    base_all_files: set[str] = set(touched)
    if base_sha is not None:
        tree_files = git_ls_tree_files(root_path, base_sha)
        if tree_files is None:
            return _incomparable_contract_result(base_sha, head_sha, f"Lỗi/timeout khi chạy git ls-tree tại {base_sha}.")
        for p in tree_files:
            if Path(p).suffix.lower() in _CODE_EXTS and (source is None or source.allows(p)):
                base_all_files.add(p)
    else:
        for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep"):
            rel_db = str(r[0])
            if source is None or source.allows(rel_db):
                base_all_files.add(rel_db)

    base_snaps, head_snaps, head_texts, show_err = _load_contract_snapshots(
        conn, root_path, touched, base_all_files,
        base_sha=base_sha, head_sha=head_sha, before_snapshots=before_snapshots, source=source,
    )
    if show_err is not None:
        return _incomparable_contract_result(base_sha, head_sha, show_err)

    delta_obj = diff_snapshots(
        base_snaps, head_snaps, touched,
        after_conn=conn, root=root_path, file_texts=head_texts,
        source=source, pure_deletion_files=pure_del_files,
    )
    delta_obj.hunks = hunks
    delta_obj.pure_deletions = sorted(pure_del_files) if pure_del_files else []
    return {
        "base_sha": base_sha,
        "head_sha": head_sha,
        "comparable": True,
        "missing_sides_reason": None,
        "hunks": hunks,
        "delta": delta_obj.to_dict(),
    }
