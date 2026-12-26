"""Clean-room Git co-change coupling analysis (Zimmermann et al., IEEE TSE 2005).

Scans read-only Git commit history via `safe_git_cmd`, skipping bulk commits
(> 50 files), detecting shallow clones / missing Git fail-closed, and reporting
strongly coupled file pairs (`co_changes >= 3` and
`coupling = co_changes / max(changes(A), changes(B)) >= 0.3`) plus `missing_partners`.
"""
from __future__ import annotations

import re
import subprocess
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from itertools import combinations
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, GENERATED_SUFFIXES, SKIP_DIRS, language_of

DEFAULT_SINCE = "6 months ago"
DEFAULT_MAX_COMMITS = 2000
DEFAULT_MAX_FILES_PER_COMMIT = 50
DEFAULT_MIN_CO_CHANGES = 3
DEFAULT_MIN_COUPLING = 0.3
TIMEOUT = 15
_COMMIT_MARKER = "__NEXGRAPH_COMMIT__"
_SAFE_SINCE_RE = re.compile(r"^[A-Za-z0-9 .,:T_+/@-]{1,64}$")
_SAFE_SCOPE_RE = re.compile(r"^[A-Za-z0-9._/-]{1,256}$")
_SHORT_WINDOW_RE = re.compile(r"^(\d{1,4})([dwmy])$", re.IGNORECASE)


@dataclass(frozen=True)
class CoupledPair:
    file_a: str
    file_b: str
    co_changes: int
    changes_a: int
    changes_b: int
    coupling: float
    max_denom: int | None = None
    coupling_max: float | None = None
    shared_commits: tuple[dict[str, Any], ...] = ()

    def __post_init__(self) -> None:
        if self.max_denom is None:
            object.__setattr__(self, "max_denom", max(self.changes_a, self.changes_b))
        if self.coupling_max is None:
            object.__setattr__(self, "coupling_max", self.coupling)

    def to_dict(self) -> dict[str, object]:
        eff_denom = self.max_denom if self.max_denom is not None else max(self.changes_a, self.changes_b)
        eff_ratio = self.coupling_max if self.coupling_max is not None else self.coupling
        return {
            "file_a": self.file_a,
            "file_b": self.file_b,
            "co_changes": self.co_changes,
            "changes_a": self.changes_a,
            "changes_b": self.changes_b,
            "max_denom": eff_denom,
            "coupling": self.coupling,
            "coupling_max": eff_ratio,
            "coupling_pct": round(float(eff_ratio) * 100.0, 1),
            "shared_commits": list(self.shared_commits),
        }


@dataclass(frozen=True)
class CouplingResult:
    available: bool
    pairs: list[CoupledPair]
    note: str | None = None
    status: str = "ok"
    shallow_clone: bool = False
    history_limited: bool = False
    history_limit_reason: str | None = None
    window: dict[str, Any] = field(default_factory=dict)
    scope: str | None = None
    min_co_changes: int = DEFAULT_MIN_CO_CHANGES
    min_coupling: float = DEFAULT_MIN_COUPLING
    missing_partners: list[dict[str, Any]] = field(default_factory=list)
    commits: list[dict[str, Any]] = field(default_factory=list)
    coupling_max: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "status": self.status,
            "reason": self.note,
            "note": self.note,
            "shallow_clone": self.shallow_clone,
            "history_limited": self.history_limited,
            "history_limit_reason": self.history_limit_reason,
            "window": dict(self.window),
            "scope": self.scope,
            "min_co_changes": self.min_co_changes,
            "min_coupling": self.min_coupling,
            "pairs": [p.to_dict() for p in self.pairs],
            "missing_partners": list(self.missing_partners),
            "coupling_max": self.coupling_max,
            "commits": list(self.commits),
        }


@dataclass(frozen=True)
class _ParsedCommit:
    sha: str
    timestamp: str
    author: str
    subject: str
    files: list[str]


def _is_relevant_path(path: str) -> bool:
    if not path or path.endswith(GENERATED_SUFFIXES):
        return False
    parts = path.split("/")
    if set(parts[:-1]) & SKIP_DIRS:
        return False
    lang = language_of(path)
    return lang is not None and lang not in CONFIG_LANGUAGES


def _normalize_since(since: str | None, window: str | None) -> tuple[str | None, str | None]:
    raw = window if window is not None else since
    if raw is None:
        return None, None
    if not isinstance(raw, str) or "\0" in raw or "\n" in raw or "\r" in raw:
        raise ValueError("Cửa sổ thời gian không hợp lệ")
    cleaned = raw.strip()
    if not cleaned:
        return None, None
    if cleaned.startswith("-"):
        raise ValueError("Cửa sổ thời gian không hợp lệ")
    if cleaned.lower() == "all":
        return None, "all"
    m = _SHORT_WINDOW_RE.fullmatch(cleaned)
    if m:
        num = int(m.group(1))
        unit = {"d": "days", "w": "weeks", "m": "months", "y": "years"}[m.group(2).lower()]
        return f"{num} {unit} ago", cleaned
    if not _SAFE_SINCE_RE.fullmatch(cleaned):
        raise ValueError("Cửa sổ thời gian không hợp lệ")
    return cleaned, cleaned


def _normalize_scope(scope: str | Iterable[str] | None) -> tuple[tuple[str, ...] | None, str | None]:
    if scope is None:
        return None, None
    items = [scope] if isinstance(scope, str) else list(scope)
    prefixes: list[str] = []
    for raw in items:
        if not isinstance(raw, str) or "\0" in raw or "\n" in raw or "\r" in raw:
            raise ValueError("Phạm vi scope không hợp lệ")
        cleaned = raw.strip().replace("\\", "/").strip("/")
        if not cleaned:
            continue
        if cleaned.startswith("-") or ".." in cleaned.split("/") or not _SAFE_SCOPE_RE.fullmatch(cleaned):
            raise ValueError("Phạm vi scope không hợp lệ")
        prefixes.append(cleaned)
    if not prefixes:
        return None, None
    uniq = tuple(dict.fromkeys(prefixes))
    label = uniq[0] if len(uniq) == 1 else f"{len(uniq)} paths"
    return uniq, label


def _matches_scope(path: str, prefixes: tuple[str, ...] | None) -> bool:
    if not prefixes:
        return True
    return any(path == p or path.startswith(p + "/") for p in prefixes)


def _parse_commit_header(line: str) -> tuple[str, str, str, str] | None:
    if line == _COMMIT_MARKER:
        return "", "", "", ""
    if line.startswith(_COMMIT_MARKER + "\t"):
        parts = line.split("\t", 4)
        sha = parts[1] if len(parts) > 1 else ""
        ts = parts[2] if len(parts) > 2 else ""
        author = parts[3] if len(parts) > 3 else ""
        subject = parts[4] if len(parts) > 4 else ""
        return sha, ts, author, subject
    return None


def _parse_commits_with_meta(
    log_output: str,
    max_files_per_commit: int,
    scope_prefixes: tuple[str, ...] | None = None,
    *,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[list[_ParsedCommit], int]:
    """Parse git log output; returns `(filtered_commits, raw_non_empty_commit_count)`."""
    commits: list[_ParsedCommit] = []
    raw_commit_count = 0
    current_files: set[str] = set()
    cur_meta: tuple[str, str, str, str] | None = None

    def _allowed(rel: str) -> bool:
        if source is not None and not source.allows(rel):
            return False
        return keep_file is None or keep_file(rel)

    def _flush() -> None:
        nonlocal raw_commit_count
        if cur_meta is None:
            return
        if 0 < len(current_files) <= max_files_per_commit:
            raw_commit_count += 1
            scoped = sorted(f for f in current_files if _matches_scope(f, scope_prefixes) and _allowed(f))
            if scoped:
                sha, ts, author, subject = cur_meta
                commits.append(_ParsedCommit(sha=sha, timestamp=ts, author=author, subject=subject, files=scoped))

    for raw_line in log_output.splitlines():
        line = raw_line.strip()
        hdr = _parse_commit_header(line)
        if hdr is not None:
            _flush()
            current_files = set()
            cur_meta = hdr
            continue
        if cur_meta is None or not line:
            continue
        norm = line.replace("\\", "/")
        if _is_relevant_path(norm):
            current_files.add(norm)
    _flush()
    return commits, raw_commit_count


def _parse_commits(log_output: str, max_files_per_commit: int) -> list[list[str]]:
    commits, _ = _parse_commits_with_meta(log_output, max_files_per_commit)
    return [c.files for c in commits]


def _probe_repo_and_shallow(root: Path) -> tuple[str, bool, str | None]:
    """Return `(status, is_shallow, note)` where `status` is `'ok'|'no_git'|'not_repo'`."""
    if not (root / ".git").exists():
        try:
            proc = run_captured(
                safe_git_cmd("rev-parse", "--is-inside-work-tree", config=("core.quotepath=off",)),
                cwd=root,
                env=safe_git_env(),
                timeout=TIMEOUT,
            )
        except FileNotFoundError:
            return "no_git", False, "Không tìm thấy lệnh git"
        except (OSError, subprocess.SubprocessError):
            return "not_repo", False, "Không phải kho Git"
        if proc.returncode != 0 or proc.stdout.decode("utf-8", "replace").strip() != "true":
            return "not_repo", False, "Không phải kho Git"

    try:
        sh = run_captured(
            safe_git_cmd("rev-parse", "--is-shallow-repository", config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=TIMEOUT,
        )
    except FileNotFoundError:
        return "no_git", False, "Không tìm thấy lệnh git"
    except (OSError, subprocess.SubprocessError):
        return "ok", False, None
    is_shallow = sh.returncode == 0 and sh.stdout.decode("utf-8", "replace").strip().lower() == "true"
    return "ok", is_shallow, None


def _commit_ref_dict(c: _ParsedCommit) -> dict[str, Any]:
    return {
        "sha": c.sha,
        "short_sha": c.sha[:7] if c.sha else "",
        "subject": c.subject,
        "timestamp": c.timestamp,
        "author": c.author,
        "files": list(c.files),
    }


def _compute_pairs_and_missing(
    commits: list[_ParsedCommit],
    *,
    target_files: Iterable[str] | None,
    min_co_changes: int,
    min_coupling: float,
    limit: int,
) -> tuple[list[CoupledPair], list[dict[str, Any]]]:
    file_counts: Counter[str] = Counter()
    pair_counts: Counter[tuple[str, str]] = Counter()
    pair_commits: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for c in commits:
        for f in c.files:
            file_counts[f] += 1
        if len(c.files) >= 2:
            cref = {
                "sha": c.sha,
                "short_sha": c.sha[:7] if c.sha else "",
                "subject": c.subject,
                "timestamp": c.timestamp,
                "author": c.author,
            }
            for a, b in combinations(c.files, 2):
                pair_counts[(a, b)] += 1
                if len(pair_commits[(a, b)]) < 20:
                    pair_commits[(a, b)].append(cref)

    target_set = {f.replace("\\", "/").lstrip("/") for f in target_files if f} if target_files is not None else None
    pairs: list[CoupledPair] = []
    missing_partners: list[dict[str, Any]] = []
    for (a, b), co in pair_counts.items():
        if co < min_co_changes:
            continue
        if target_set is not None and a not in target_set and b not in target_set:
            continue
        ca, cb = file_counts[a], file_counts[b]
        denom = max(ca, cb)
        if denom <= 0:
            continue
        ratio = round(co / denom, 4)
        if ratio < min_coupling:
            continue
        shared = tuple(pair_commits[(a, b)])
        pairs.append(
            CoupledPair(
                a, b, co, ca, cb, ratio,
                max_denom=denom,
                coupling_max=ratio,
                shared_commits=shared,
            )
        )
        if target_set is not None and (a in target_set) != (b in target_set):
            changed_f, partner_f = (a, b) if a in target_set else (b, a)
            c_changed, c_partner = (ca, cb) if a in target_set else (cb, ca)
            missing_partners.append({
                "changed_file": changed_f,
                "partner_file": partner_f,
                "co_changes": co,
                "changes_changed": c_changed,
                "changes_partner": c_partner,
                "max_denom": denom,
                "coupling_max": ratio,
                "shared_commits": list(shared),
                "is_graph_edge": False,
            })

    pairs.sort(key=lambda p: (-p.coupling, -p.co_changes, p.file_a, p.file_b))
    missing_partners.sort(
        key=lambda m: (-float(m["coupling_max"]), -int(m["co_changes"]), str(m["changed_file"]), str(m["partner_file"]))
    )
    cap = max(1, limit)
    return pairs[:cap], missing_partners[:cap]


def _fail_coupling(
    *,
    note: str,
    status: str,
    shallow_clone: bool = False,
    window: dict[str, Any] | None = None,
    scope: str | None = None,
    min_co_changes: int = DEFAULT_MIN_CO_CHANGES,
    min_coupling: float = DEFAULT_MIN_COUPLING,
) -> CouplingResult:
    return CouplingResult(
        available=False,
        pairs=[],
        note=note,
        status=status,
        shallow_clone=shallow_clone,
        history_limited=True,
        history_limit_reason=status,
        window=window or {},
        scope=scope,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
    )


def analyze_git_coupling(
    root: Path,
    *,
    target_files: Iterable[str] | None = None,
    since: str = DEFAULT_SINCE,
    window: str | None = None,
    scope: str | Iterable[str] | None = None,
    max_commits: int = DEFAULT_MAX_COMMITS,
    max_files_per_commit: int = DEFAULT_MAX_FILES_PER_COMMIT,
    min_co_changes: int = DEFAULT_MIN_CO_CHANGES,
    min_coupling: float = DEFAULT_MIN_COUPLING,
    limit: int = 50,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> CouplingResult:
    """Compute evolutionary co-change coupling pairs over Git history without writing to `.git`."""
    root = Path(root)
    try:
        since_arg, window_label = _normalize_since(since, window)
    except ValueError as exc:
        return _fail_coupling(note=str(exc), status="invalid_window", min_co_changes=min_co_changes, min_coupling=min_coupling)

    try:
        scope_prefixes, scope_label = _normalize_scope(scope)
    except ValueError as exc:
        return _fail_coupling(note=str(exc), status="invalid_scope", min_co_changes=min_co_changes, min_coupling=min_coupling)

    window_meta: dict[str, Any] = {
        "since": since_arg,
        "window": window_label,
        "max_commits": max(1, max_commits),
        "commit_count": 0,
    }

    repo_status, is_shallow, probe_note = _probe_repo_and_shallow(root)
    if repo_status != "ok":
        return _fail_coupling(
            note=probe_note or "Không phải kho Git",
            status=repo_status,
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )

    if is_shallow:
        return _fail_coupling(
            note="Kho Git là shallow clone, thiếu lịch sử commit",
            status="shallow_clone",
            shallow_clone=True,
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )

    log_args: list[str] = ["log"]
    if since_arg is not None:
        log_args.append(f"--since={since_arg}")
    log_args.extend([
        f"-n{max(1, max_commits)}",
        "--name-only",
        "--no-renames",
        f"--pretty=format:{_COMMIT_MARKER}\t%H\t%aI\t%an\t%s",
        "--",
    ])
    cmd = safe_git_cmd(*log_args, config=("core.quotepath=off",))
    try:
        proc = run_captured(cmd, cwd=root, env=safe_git_env(), timeout=TIMEOUT)
    except FileNotFoundError:
        return _fail_coupling(
            note="Không tìm thấy lệnh git",
            status="no_git",
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )
    except (OSError, subprocess.SubprocessError):
        return _fail_coupling(
            note="Không đọc được lịch sử Git",
            status="not_repo",
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )
    if proc.returncode != 0:
        return _fail_coupling(
            note="Kho Git chưa có lịch sử commit",
            status="insufficient_history",
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )

    commits, raw_commit_count = _parse_commits_with_meta(
        proc.stdout.decode("utf-8", "replace"),
        max_files_per_commit,
        scope_prefixes=scope_prefixes,
        source=source,
        keep_file=keep_file,
    )
    window_meta["commit_count"] = len(commits)
    capped = raw_commit_count >= max(1, max_commits)

    if not commits:
        return CouplingResult(
            available=True,
            pairs=[],
            note=None,
            status="insufficient_history",
            shallow_clone=False,
            history_limited=True,
            history_limit_reason="insufficient_history",
            window=window_meta,
            scope=scope_label,
            min_co_changes=min_co_changes,
            min_coupling=min_coupling,
        )

    safe_targets = (
        [
            f for f in target_files
            if f and (source is None or source.allows(f)) and (keep_file is None or keep_file(f))
        ]
        if target_files is not None
        else None
    )
    capped_pairs, missing_partners = _compute_pairs_and_missing(
        commits,
        target_files=safe_targets,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
        limit=limit,
    )
    insufficient = len(commits) < 2
    hist_limited = capped or insufficient
    hist_reason = "max_commits_limit" if capped else ("insufficient_history" if insufficient else None)
    return CouplingResult(
        available=True,
        pairs=capped_pairs,
        note=None,
        status="insufficient_history" if insufficient else "ok",
        shallow_clone=False,
        history_limited=hist_limited,
        history_limit_reason=hist_reason,
        window=window_meta,
        scope=scope_label,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
        missing_partners=missing_partners,
        commits=[_commit_ref_dict(c) for c in commits[:50]],
        coupling_max=capped_pairs[0].coupling_max if capped_pairs else None,
    )


def git_coupling_json(
    root: Path,
    *,
    target_files: Iterable[str] | None = None,
    limit: int = 30,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> list[dict[str, object]]:
    """Serialize coupled pairs for `/changes` and reports; returns `[]` cleanly when Git is unavailable."""
    res = analyze_git_coupling(root, target_files=target_files, limit=limit, source=source, keep_file=keep_file)
    return [p.to_dict() for p in res.pairs]


def git_coupling_report(
    root: Path,
    *,
    target_files: Iterable[str] | None = None,
    since: str = DEFAULT_SINCE,
    window: str | None = None,
    scope: str | Iterable[str] | None = None,
    max_commits: int = DEFAULT_MAX_COMMITS,
    min_co_changes: int = DEFAULT_MIN_CO_CHANGES,
    min_coupling: float = DEFAULT_MIN_COUPLING,
    limit: int = 50,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Return full `CochangeResult` dictionary including `missing_partners`, `status`, and `window`."""
    return analyze_git_coupling(
        root,
        target_files=target_files,
        since=since,
        window=window,
        scope=scope,
        max_commits=max_commits,
        min_co_changes=min_co_changes,
        min_coupling=min_coupling,
        limit=limit,
        source=source,
        keep_file=keep_file,
    ).to_dict()
