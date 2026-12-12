"""Clean-room Git co-change coupling analysis (Zimmermann et al., IEEE TSE 2005).

Scans the last 6 months of read-only Git commit history via `safe_git_cmd`,
skipping bulk commits (> 50 files), and reports strongly coupled file pairs
(`co_changes >= 3` and `coupling = co_changes / max(changes(A), changes(B)) >= 0.3`).
"""
from __future__ import annotations

import subprocess
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from itertools import combinations
from pathlib import Path

from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, GENERATED_SUFFIXES, SKIP_DIRS, language_of

DEFAULT_SINCE = "6 months ago"
DEFAULT_MAX_COMMITS = 2000
DEFAULT_MAX_FILES_PER_COMMIT = 50
DEFAULT_MIN_CO_CHANGES = 3
DEFAULT_MIN_COUPLING = 0.3
TIMEOUT = 15
_COMMIT_MARKER = "__NEXGRAPH_COMMIT__"


@dataclass(frozen=True)
class CoupledPair:
    file_a: str
    file_b: str
    co_changes: int
    changes_a: int
    changes_b: int
    coupling: float

    def to_dict(self) -> dict[str, object]:
        return {
            "file_a": self.file_a,
            "file_b": self.file_b,
            "co_changes": self.co_changes,
            "changes_a": self.changes_a,
            "changes_b": self.changes_b,
            "coupling": self.coupling,
        }


@dataclass(frozen=True)
class CouplingResult:
    available: bool
    pairs: list[CoupledPair]
    note: str | None = None


def _is_relevant_path(path: str) -> bool:
    if not path or path.endswith(GENERATED_SUFFIXES):
        return False
    parts = path.split("/")
    if set(parts[:-1]) & SKIP_DIRS:
        return False
    lang = language_of(path)
    return lang is not None and lang not in CONFIG_LANGUAGES


def _parse_commits(log_output: str, max_files_per_commit: int) -> list[list[str]]:
    commits: list[list[str]] = []
    current: set[str] = set()
    in_commit = False
    for raw_line in log_output.splitlines():
        line = raw_line.strip()
        if line == _COMMIT_MARKER:
            if in_commit and 0 < len(current) <= max_files_per_commit:
                commits.append(sorted(current))
            current = set()
            in_commit = True
            continue
        if not in_commit or not line:
            continue
        if _is_relevant_path(line):
            current.add(line)
    if in_commit and 0 < len(current) <= max_files_per_commit:
        commits.append(sorted(current))
    return commits


def analyze_git_coupling(
    root: Path,
    *,
    target_files: Iterable[str] | None = None,
    since: str = DEFAULT_SINCE,
    max_commits: int = DEFAULT_MAX_COMMITS,
    max_files_per_commit: int = DEFAULT_MAX_FILES_PER_COMMIT,
    min_co_changes: int = DEFAULT_MIN_CO_CHANGES,
    min_coupling: float = DEFAULT_MIN_COUPLING,
    limit: int = 50,
) -> CouplingResult:
    """Compute evolutionary co-change coupling pairs over Git history without writing to `.git`."""
    root = Path(root)
    if not (root / ".git").exists():
        return CouplingResult(available=False, pairs=[], note="Không phải kho Git")

    cmd = safe_git_cmd(
        "log",
        f"--since={since}",
        f"-n{max(1, max_commits)}",
        "--name-only",
        "--no-renames",
        f"--pretty=format:{_COMMIT_MARKER}",
        config=("core.quotepath=off",),
    )
    try:
        proc = run_captured(cmd, cwd=root, env=safe_git_env(), timeout=TIMEOUT)
    except FileNotFoundError:
        return CouplingResult(available=False, pairs=[], note="Không tìm thấy lệnh git")
    except (OSError, subprocess.SubprocessError):
        return CouplingResult(available=False, pairs=[], note="Không đọc được lịch sử Git")
    if proc.returncode != 0:
        return CouplingResult(available=False, pairs=[], note="Kho Git chưa có lịch sử commit")

    commits = _parse_commits(proc.stdout.decode("utf-8", "replace"), max_files_per_commit)
    if not commits:
        return CouplingResult(available=True, pairs=[], note=None)

    file_counts: Counter[str] = Counter()
    pair_counts: Counter[tuple[str, str]] = Counter()
    for files in commits:
        for f in files:
            file_counts[f] += 1
        if len(files) >= 2:
            for a, b in combinations(files, 2):
                pair_counts[(a, b)] += 1

    target_set = {f for f in target_files if f} if target_files is not None else None
    pairs: list[CoupledPair] = []
    for (a, b), co in pair_counts.items():
        if co < min_co_changes:
            continue
        if target_set is not None and a not in target_set and b not in target_set:
            continue
        ca, cb = file_counts[a], file_counts[b]
        denom = max(ca, cb)
        if denom <= 0:
            continue
        ratio = co / denom
        if ratio < min_coupling:
            continue
        pairs.append(CoupledPair(a, b, co, ca, cb, round(ratio, 4)))

    pairs.sort(key=lambda p: (-p.coupling, -p.co_changes, p.file_a, p.file_b))
    return CouplingResult(available=True, pairs=pairs[: max(1, limit)], note=None)


def git_coupling_json(
    root: Path,
    *,
    target_files: Iterable[str] | None = None,
    limit: int = 30,
) -> list[dict[str, object]]:
    """Serialize coupled pairs for `/changes` and reports; returns `[]` cleanly when Git is unavailable."""
    res = analyze_git_coupling(root, target_files=target_files, limit=limit)
    return [p.to_dict() for p in res.pairs]
