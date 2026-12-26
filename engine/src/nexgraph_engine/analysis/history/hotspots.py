"""Phân tích lịch sử Git ngoại tuyến an toàn: timeline, hotspots, bus factor, change coupling và architecture snapshots."""
from __future__ import annotations

import hashlib
import posixpath
import re
import subprocess
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from itertools import combinations
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.delta import (
    arch_view_from_json,
    compute_arch_delta,
)
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import GENERATED_SUFFIXES
from nexgraph_engine.storage.store.graph_store import GraphStore

_GIT_TIMEOUT = 30
_MAX_COUPLING_FILES_PER_COMMIT = 30
_MAX_HOTSPOTS = 100
_MAX_COUPLING_PAIRS = 100
_MAX_EVIDENCE = 12
_MAX_AREA_CONTRIBUTORS = 5
_MAX_AREA_FILES = 50
_HISTORY_NOISE_FILENAMES = frozenset({
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "uv.lock",
    "poetry.lock",
    "pipfile.lock",
    "go.sum",
    "composer.lock",
    "gemfile.lock",
    "pubspec.lock",
    "flake.lock",
    "packages.lock.json",
    "podfile.lock",
    "parser.c",
})
_HISTORY_NOISE_DIRS = frozenset({"vendor", "vendored", "node_modules", "dist", "build", "target"})
_SHA_HEADER_RE = re.compile(r"^\x1e([0-9a-fA-F]{40,64})$")
_NUMSTAT_RE = re.compile(r"^\n?(\d+|-)\t(\d+|-)\t(.+)$", re.DOTALL)
_SAFE_SINCE_RE = re.compile(r"^[A-Za-z0-9 .,:T_+/@-]{1,64}$")
_SAFE_SCOPE_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,256}$")
_SHORT_WINDOW_RE = re.compile(r"^(\d{1,4})([dwmy])$", re.IGNORECASE)
_COMMIT_ROLE_RE = re.compile(r"^(feat|fix|refactor|perf|test|docs|chore|build|ci|style)\b", re.IGNORECASE)


@dataclass
class _CommitRecord:
    sha: str
    author: str
    email: str
    timestamp: str
    message: str
    files: list[tuple[str, int, int]]


def _empty_git_history(
    *,
    reason: str | None = "not_repo",
    shallow_clone: bool = False,
    scope: str | None = None,
    window: str | None = None,
) -> dict[str, Any]:
    return {
        "has_git": False,
        "reason": reason,
        "head_sha": None,
        "branch": None,
        "shallow_clone": shallow_clone,
        "history_limited": True,
        "history_limit_reason": reason,
        "scope": scope,
        "window": window,
        "timeline": [],
        "hotspots": [],
        "bus_factor": [],
        "change_coupling": [],
        "snapshots": [],
        "stats": {
            "commits": 0,
            "contributors": 0,
            "files": 0,
            "hotspot_files": 0,
            "coupling_pairs": 0,
            "bus_factor_risk_areas": 0,
        },
        "evidence": [],
    }


def _run_git_detailed(root: Path, *args: str) -> tuple[bytes | None, str | None]:
    try:
        proc = run_captured(
            safe_git_cmd(*args, config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=_GIT_TIMEOUT,
        )
    except FileNotFoundError:
        return None, "no_git"
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except (OSError, subprocess.SubprocessError):
        return None, "failed"
    if proc.returncode != 0:
        return None, "failed"
    return proc.stdout, None


def _run_git(root: Path, *args: str) -> bytes | None:
    out, _ = _run_git_detailed(root, *args)
    return out


def _resolve_git_state(root: Path) -> tuple[str | None, bool, str | None]:
    """Trả `(head_sha, is_shallow, fail_reason)` cho `root` mà không sửa working tree."""
    inside, err = _run_git_detailed(root, "rev-parse", "--is-inside-work-tree")
    if err == "no_git":
        return None, False, "no_git"
    if inside is None or inside.decode("utf-8", "replace").strip() != "true":
        return None, False, "not_repo"
    head_raw, herr = _run_git_detailed(root, "rev-parse", "--verify", "--end-of-options", "HEAD")
    if herr == "no_git":
        return None, False, "no_git"
    if head_raw is None:
        return None, False, "no_commit"
    sha = head_raw.decode("utf-8", "replace").strip()
    if len(sha) < 40:
        return None, False, "no_commit"
    shallow_raw, _ = _run_git_detailed(root, "rev-parse", "--is-shallow-repository")
    is_shallow = shallow_raw is not None and shallow_raw.decode("utf-8", "replace").strip().lower() == "true"
    return sha, is_shallow, None


def _normalize_window(window: str | None) -> tuple[str | None, str | None]:
    if window is None:
        return None, None
    if not isinstance(window, str) or "\0" in window or "\n" in window or "\r" in window:
        raise ValueError("Cửa sổ thời gian không hợp lệ")
    cleaned = window.strip()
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


def _resolve_scope_filter(
    store: GraphStore,
    scope: str | None,
) -> tuple[Callable[[str], bool] | None, str | None]:
    if scope is None:
        return None, None
    if not isinstance(scope, str) or "\0" in scope or "\n" in scope or "\r" in scope:
        raise ValueError("Phạm vi scope không hợp lệ")
    cleaned = scope.strip().replace("\\", "/")
    if not cleaned or cleaned.lower() in ("all", "project"):
        return None, None
    if cleaned.startswith("-") or ".." in cleaned.split("/") or not _SAFE_SCOPE_RE.fullmatch(cleaned):
        raise ValueError("Phạm vi scope không hợp lệ")
    if cleaned.startswith(("com:", "cluster:")):
        _, _, raw_cid = cleaned.partition(":")
        if not raw_cid.isdigit():
            raise ValueError("Mã cụm scope không hợp lệ")
        cid = int(raw_cid)
        cluster_files = {
            str(r[0])
            for r in store.conn.execute(
                "SELECT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.loai_nut = 'file' AND n.ma_khoi = ?",
                (cid,),
            )
        }
        return (lambda rel: rel in cluster_files), cleaned
    prefix = cleaned.strip("/")
    if not prefix:
        return None, None
    return (lambda rel: rel == prefix or rel.startswith(prefix + "/")), prefix


def _normalize_git_path(raw: str) -> str:
    rel = raw.replace("\\", "/").strip()
    while rel.startswith("./"):
        rel = rel[2:]
    return rel


def _is_history_noise_path(rel: str) -> bool:
    low = rel.lower()
    if low.endswith(GENERATED_SUFFIXES):
        return True
    parts = low.split("/")
    if parts[-1] in _HISTORY_NOISE_FILENAMES:
        return True
    return bool(set(parts[:-1]) & _HISTORY_NOISE_DIRS)


def _is_allowed_path(
    rel: str,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
) -> bool:
    if not rel or rel == EXTERNAL_FILE or _is_history_noise_path(rel) or not policy.allows(rel):
        return False
    return keep_file is None or keep_file(rel)


def _parse_git_log_z(
    raw: bytes,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
) -> list[_CommitRecord]:
    text = raw.decode("utf-8", errors="replace")
    if not text:
        return []
    tokens = text.split("\0")
    commits: list[_CommitRecord] = []
    idx = 0
    total = len(tokens)
    while idx < total:
        m = _SHA_HEADER_RE.match(tokens[idx])
        if not m:
            idx += 1
            continue
        if idx + 4 >= total:
            break
        sha = m.group(1)
        author = tokens[idx + 1].strip() or "unknown"
        email = tokens[idx + 2].strip()
        timestamp = tokens[idx + 3].strip()
        message = tokens[idx + 4].strip()
        idx += 5

        seen_files: dict[str, tuple[int, int]] = {}
        while idx < total and not _SHA_HEADER_RE.match(tokens[idx]):
            tok = tokens[idx]
            idx += 1
            if not tok or tok == "\n":
                continue
            nm = _NUMSTAT_RE.match(tok)
            if not nm:
                continue
            ins = int(nm.group(1)) if nm.group(1).isdigit() else 0
            dels = int(nm.group(2)) if nm.group(2).isdigit() else 0
            rel = _normalize_git_path(nm.group(3))
            if not _is_allowed_path(rel, policy, keep_file):
                continue
            prev_ins, prev_dels = seen_files.get(rel, (0, 0))
            seen_files[rel] = (prev_ins + ins, prev_dels + dels)

        files = [(rel, counts[0], counts[1]) for rel, counts in seen_files.items()]
        commits.append(
            _CommitRecord(
                sha=sha,
                author=author,
                email=email,
                timestamp=timestamp,
                message=message,
                files=files,
            )
        )
    return commits


def _author_id(author: str, email: str) -> str:
    if email:
        return hashlib.sha256(email.lower().encode("utf-8")).hexdigest()[:12]
    return author


def _load_file_complexity(store: GraphStore) -> dict[str, int]:
    """Đo độ phức tạp tĩnh từ `tep`/`nut`/`canh` (số ký hiệu + số cạnh liên quan)."""
    symbols_by_file: dict[str, int] = {}
    for row in store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file, count(n.ma_nut) AS sym_cnt"
        " FROM tep t LEFT JOIN nut n ON n.ma_tep = t.ma_tep"
        " AND n.loai_nut NOT IN ('file', 'directory', 'repository')"
        " GROUP BY t.ma_tep"
    ):
        symbols_by_file[str(row["file"])] = int(row["sym_cnt"])

    edges_by_file: Counter[str] = Counter()
    for row in store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file, count(*) AS cnt"
        " FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE c.loai_canh NOT IN ('CONTAINS', 'DEFINES')"
        " GROUP BY t.ma_tep"
    ):
        edges_by_file[str(row["file"])] = int(row["cnt"])

    complexity: dict[str, int] = {}
    for rel, syms in symbols_by_file.items():
        complexity[rel] = max(1, syms + edges_by_file.get(rel, 0))
    return complexity


def _build_timeline(commits: list[_CommitRecord]) -> list[dict[str, Any]]:
    return [
        {
            "sha": c.sha,
            "short_sha": c.sha[:7],
            "author": c.author,
            "email_hash_or_name": _author_id(c.author, c.email),
            "timestamp": c.timestamp,
            "message": c.message,
            "files_changed": len(c.files),
            "insertions": sum(ins for _, ins, _ in c.files),
            "deletions": sum(dels for _, _, dels in c.files),
        }
        for c in commits
    ]


def _commit_role(message: str) -> str:
    m = _COMMIT_ROLE_RE.match((message or "").strip())
    return m.group(1).lower() if m else "other"


def _build_hotspots(
    commits: list[_CommitRecord],
    complexity_map: dict[str, int],
    *,
    coupling_by_file: dict[str, tuple[float, int]] | None = None,
    shallow_clone: bool = False,
    history_limited: bool = False,
    history_limit_reason: str | None = None,
) -> list[dict[str, Any]]:
    file_commits: Counter[str] = Counter()
    file_churn: Counter[str] = Counter()
    file_ins: Counter[str] = Counter()
    file_dels: Counter[str] = Counter()
    file_last_mod: dict[str, str] = {}
    file_authors: dict[str, Counter[str]] = defaultdict(Counter)
    file_roles: dict[str, Counter[str]] = defaultdict(Counter)

    for c in commits:
        role = _commit_role(c.message)
        for rel, ins, dels in c.files:
            file_commits[rel] += 1
            file_churn[rel] += ins + dels
            file_ins[rel] += ins
            file_dels[rel] += dels
            if rel not in file_last_mod:
                file_last_mod[rel] = c.timestamp
            file_authors[rel][c.author] += 1
            file_roles[rel][role] += 1

    hotspots: list[dict[str, Any]] = []
    for rel, cnt in file_commits.items():
        comp = complexity_map.get(rel, 1)
        churn = file_churn[rel]
        score = round(cnt * comp + churn * 0.05, 2)
        top_authors = [
            author
            for author, _ in sorted(
                file_authors[rel].items(),
                key=lambda item: (-item[1], item[0]),
            )[:3]
        ]
        c_info = coupling_by_file.get(rel) if coupling_by_file else None
        hotspots.append(
            {
                "file": rel,
                "commits_count": cnt,
                "churn": churn,
                "insertions": file_ins[rel],
                "deletions": file_dels[rel],
                "authors_count": len(file_authors[rel]),
                "primary_author": top_authors[0] if top_authors else None,
                "complexity": comp,
                "hotspot_score": score,
                "last_modified": file_last_mod.get(rel, ""),
                "top_authors": top_authors,
                "role_summary": dict(sorted(file_roles[rel].items())),
                "shallow_clone": shallow_clone,
                "history_limited": history_limited,
                "history_limit_reason": history_limit_reason,
                "coupling_max": c_info[0] if c_info is not None else None,
                "max_denom": c_info[1] if c_info is not None else cnt,
            }
        )

    hotspots.sort(
        key=lambda item: (
            -float(item["hotspot_score"]),
            -int(item["commits_count"]),
            -int(item["churn"]),
            str(item["file"]),
        )
    )
    return hotspots[:_MAX_HOTSPOTS]


def _build_bus_factor(commits: list[_CommitRecord]) -> list[dict[str, Any]]:
    area_files: dict[str, set[str]] = defaultdict(set)
    area_authors: dict[str, Counter[str]] = defaultdict(Counter)

    # Đếm theo commit (một commit sửa nhiều tệp cùng vùng chỉ tính một lần).
    for c in commits:
        areas_in_commit: set[str] = set()
        for rel, _, _ in c.files:
            area = posixpath.dirname(rel) or "(root)"
            area_files[area].add(rel)
            areas_in_commit.add(area)
        for area in areas_in_commit:
            area_authors[area][c.author] += 1

    out: list[dict[str, Any]] = []
    for area, files_set in area_files.items():
        counts = area_authors[area]
        total_touches = sum(counts.values())
        if total_touches <= 0:
            continue
        ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
        primary_author, primary_count = ranked[0]
        share_pct = round(primary_count * 100.0 / total_touches, 1)
        contributors_count = len(counts)
        at_risk = contributors_count <= 1 or share_pct >= 80.0
        out.append(
            {
                "area": area,
                "files_count": len(files_set),
                "primary_author": primary_author,
                "primary_share_pct": share_pct,
                "contributors_count": contributors_count,
                "at_risk": at_risk,
                "total_commits": total_touches,
                "contributors": [
                    {
                        "author": author,
                        "commits": count,
                        "share_pct": round(count * 100.0 / total_touches, 1),
                    }
                    for author, count in ranked[:_MAX_AREA_CONTRIBUTORS]
                ],
                "files": sorted(files_set)[:_MAX_AREA_FILES],
            }
        )

    out.sort(
        key=lambda item: (
            not bool(item["at_risk"]),
            -float(item["primary_share_pct"]),
            -int(item["files_count"]),
            str(item["area"]),
        )
    )
    return out


def _build_change_coupling(commits: list[_CommitRecord]) -> list[dict[str, Any]]:
    pair_counts: Counter[tuple[str, str]] = Counter()
    pair_commits: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    file_commits: Counter[str] = Counter()
    eligible_commits = 0
    for c in commits:
        rels = sorted({rel for rel, _, _ in c.files})
        if not rels:
            continue
        eligible_commits += 1
        file_commits.update(rels)
        if 2 <= len(rels) <= _MAX_COUPLING_FILES_PER_COMMIT:
            cref = {
                "sha": c.sha,
                "short_sha": c.sha[:7],
                "subject": c.message,
                "timestamp": c.timestamp,
                "author": c.author,
            }
            for a, b in combinations(rels, 2):
                pair_counts[(a, b)] += 1
                if len(pair_commits[(a, b)]) < 20:
                    pair_commits[(a, b)].append(cref)

    denom = max(1, eligible_commits)
    pairs: list[dict[str, Any]] = []
    for (a, b), count in pair_counts.items():
        if count < 2:
            continue
        ca, cb = file_commits[a], file_commits[b]
        max_denom = max(1, ca, cb)
        coupling_max = round(count / max_denom, 4)
        pairs.append(
            {
                "file_a": a,
                "file_b": b,
                "co_changes": count,
                "support_pct": round(count * 100.0 / denom, 1),
                "commits_a": ca,
                "commits_b": cb,
                "max_denom": max_denom,
                "coupling_max": coupling_max,
                # Đồng nhất với `changes/coupling.py`: co_changes / max(commits_a, commits_b) * 100.
                "coupling_pct": round(coupling_max * 100.0, 1),
                "shared_commits": pair_commits[(a, b)],
            }
        )

    pairs.sort(
        key=lambda item: (
            -int(item["co_changes"]),
            -float(item["support_pct"]),
            str(item["file_a"]),
            str(item["file_b"]),
        )
    )
    return pairs[:_MAX_COUPLING_PAIRS]


def _filter_delta_blocks(
    delta_dict: dict[str, Any],
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    def _block_allowed(b: dict[str, Any]) -> bool:
        bid = str(b.get("id") or "")
        if bid.startswith("file:"):
            rel = bid[len("file:") :]
            return _is_allowed_path(rel, policy, keep_file)
        return True

    filtered = dict(delta_dict)
    for key in ("added_blocks", "removed_blocks", "changed_blocks"):
        filtered[key] = [b for b in delta_dict.get(key, []) if _block_allowed(b)]
    summary = dict(delta_dict.get("summary") or {})
    summary["added_blocks"] = len(filtered["added_blocks"])
    summary["removed_blocks"] = len(filtered["removed_blocks"])
    summary["changed_blocks"] = len(filtered["changed_blocks"])
    filtered["summary"] = summary
    return filtered


def _build_snapshots(
    store: GraphStore,
    policy: SourcePolicy,
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    snaps = store.list_arch_snapshots(limit=20)
    if not snaps:
        return []
    parsed_views = [
        arch_view_from_json(s.arch_json, fallback_commit=s.commit_sha)
        for s in snaps
    ]
    out: list[dict[str, Any]] = []
    for idx, snap in enumerate(snaps):
        view = parsed_views[idx]
        delta_payload: dict[str, Any] | None = None
        if idx + 1 < len(snaps):
            prev_snap = snaps[idx + 1]
            prev_view = parsed_views[idx + 1]
            raw_delta = compute_arch_delta(
                prev_view,
                view,
                base_commit=prev_snap.commit_sha,
                head_commit=snap.commit_sha,
                base_source="snapshot",
                head_source="snapshot",
            ).to_dict()
            delta_payload = _filter_delta_blocks(raw_delta, policy, keep_file)
        out.append(
            {
                "id": snap.id,
                "commit_sha": snap.commit_sha,
                "short_sha": snap.commit_sha[:7],
                "created_at": snap.created_at,
                "blocks_count": len(view.blocks),
                "links_count": len(view.links),
                "delta_from_previous": delta_payload,
            }
        )
    return out


def build_git_history(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    max_commits: int = 200,
    lang: str = "vi",
    scope: str | None = None,
    window: str | None = None,
) -> dict[str, Any]:
    """Phân tích lịch sử Git và ảnh chụp kiến trúc cho dự án tại `root`."""
    root_path = Path(root)
    try:
        since_arg, window_label = _normalize_window(window)
    except ValueError:
        return _empty_git_history(reason="invalid_window", scope=scope, window=window)

    try:
        scope_pred, scope_label = _resolve_scope_filter(store, scope)
    except ValueError:
        return _empty_git_history(reason="invalid_scope", scope=scope, window=window_label)

    head_sha, is_shallow, fail_reason = _resolve_git_state(root_path)
    if head_sha is None:
        return _empty_git_history(
            reason=fail_reason or "not_repo",
            shallow_clone=is_shallow,
            scope=scope_label,
            window=window_label,
        )

    limit = max(1, min(int(max_commits), 1000))
    log_args: list[str] = ["log", f"-n{limit}"]
    if since_arg is not None:
        log_args.append(f"--since={since_arg}")
    log_args.extend([
        "--no-renames",
        "--date=iso-strict",
        "--numstat",
        "-z",
        "--relative",
        "--format=%x1e%H%x00%an%x00%ae%x00%aI%x00%s",
        "--",
        ".",
    ])
    raw_log, log_err = _run_git_detailed(root_path, *log_args)
    if raw_log is None:
        if log_err == "timeout":
            res = _empty_git_history(
                reason="timeout",
                shallow_clone=is_shallow,
                scope=scope_label,
                window=window_label,
            )
            res["has_git"] = True
            res["head_sha"] = head_sha
            return res
        return _empty_git_history(
            reason=log_err or "not_repo",
            shallow_clone=is_shallow,
            scope=scope_label,
            window=window_label,
        )

    policy = SourcePolicy(root_path, store.last_exclude())
    effective_keep = keep_file
    if scope_pred is not None:
        prev_keep = keep_file

        def _scoped_keep(rel: str) -> bool:
            return scope_pred(rel) and (prev_keep is None or prev_keep(rel))

        effective_keep = _scoped_keep

    parsed_commits = _parse_git_log_z(raw_log, policy, effective_keep)
    commits = [c for c in parsed_commits if c.files] if scope_pred is not None else parsed_commits
    complexity_map = _load_file_complexity(store)

    capped = len(parsed_commits) >= limit
    if is_shallow:
        history_limited = True
        history_limit_reason: str | None = "shallow_clone"
    elif capped:
        history_limited = True
        history_limit_reason = "max_commits_limit"
    elif not commits:
        history_limited = True
        history_limit_reason = "insufficient_history"
    else:
        history_limited = False
        history_limit_reason = None

    timeline = _build_timeline(commits)
    change_coupling = _build_change_coupling(commits)
    coupling_by_file: dict[str, tuple[float, int]] = {}
    for pair in change_coupling:
        cmax = float(pair["coupling_max"])
        mden = int(pair["max_denom"])
        for fk in (str(pair["file_a"]), str(pair["file_b"])):
            prev = coupling_by_file.get(fk)
            if prev is None or cmax > prev[0]:
                coupling_by_file[fk] = (cmax, mden)

    hotspots = _build_hotspots(
        commits,
        complexity_map,
        coupling_by_file=coupling_by_file,
        shallow_clone=is_shallow,
        history_limited=history_limited,
        history_limit_reason=history_limit_reason,
    )
    bus_factor = _build_bus_factor(commits)
    snapshots = _build_snapshots(store, policy, effective_keep)

    unique_authors = {c.author for c in commits}
    unique_files = {rel for c in commits for rel, _, _ in c.files}
    branch_raw = _run_git(root_path, "symbolic-ref", "--quiet", "--short", "HEAD")
    branch = branch_raw.decode("utf-8", "replace").strip() or None if branch_raw else None
    risk_areas = sum(1 for item in bus_factor if item["at_risk"])
    en = lang == "en"
    evidence = [
        {
            "file": h["file"],
            "line": 1,
            "label": (
                f"{h['file']} ({h['commits_count']} commits, score {h['hotspot_score']})"
                if en
                else f"{h['file']} ({h['commits_count']} commit, điểm {h['hotspot_score']})"
            ),
        }
        for h in hotspots[:_MAX_EVIDENCE]
    ]

    return {
        "has_git": True,
        "reason": history_limit_reason,
        "head_sha": head_sha,
        "branch": branch,
        "shallow_clone": is_shallow,
        "history_limited": history_limited,
        "history_limit_reason": history_limit_reason,
        "scope": scope_label,
        "window": window_label,
        "timeline": timeline,
        "hotspots": hotspots,
        "bus_factor": bus_factor,
        "change_coupling": change_coupling,
        "snapshots": snapshots,
        "stats": {
            "commits": len(timeline),
            "contributors": len(unique_authors),
            "files": len(unique_files),
            "hotspot_files": len(hotspots),
            "coupling_pairs": len(change_coupling),
            "bus_factor_risk_areas": risk_areas,
        },
        "evidence": evidence,
    }
