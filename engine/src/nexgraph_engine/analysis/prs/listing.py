# Copyright 2026 Safi Shamsi and the Graphify contributors (original PR parsing/triage logic in graphify/serve.py and graphify/prs.py)
# Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph modifications)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
#
# Notice of modification (Apache-2.0 §4(b)):
# This file adapts PR status parsing and deterministic triage from Graphify
# (`graphify/serve.py` and `graphify/prs.py`, v0.9.120, Apache-2.0; see
# `engine/third_party/graphify/NOTICE` and `NOTICE`), modified by the NexGraph
# authors to integrate SQLite graph impact propagation and Vietnamese UI labels.

"""Danh sách PR mở: phân loại bằng chính hàm của graphify (`_parse_pr_dict` -> `PRInfo.status`), xung đột theo tệp
và theo vùng ảnh hưởng trên đồ thị, triage tất định giống tool MCP `triage_prs` của graphify (`serve.py:3363`)."""
from __future__ import annotations

import json
import re
import sqlite3
import subprocess
from collections.abc import Mapping
from contextlib import closing
from datetime import UTC
from itertools import combinations
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.adapters.graphify.serve import _PR_JSON_FIELDS, _STATUS_ORDER, PRInfo, _parse_pr_dict

from nexgraph_engine.analysis.arch.arch_rules import check_arch_rules
from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact.analyze import analyze, map_to_nodes, propagate
from nexgraph_engine.analysis.impact.risk import _has_test_coverage_data
from nexgraph_engine.analysis.prs import gh
from nexgraph_engine.analysis.prs.diff import DiffFile, parse_unified_diff, to_changeset
from nexgraph_engine.analysis.prs.hunk_triage import (
    SECURITY_KEYWORDS,
    analyze_pr_contracts,
    classify_hunk,
    detect_reversed_edge_files,
    match_security_keywords,
)
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, is_test_path, language_of
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

__all__ = [
    "FIELDS",
    "MAX_CONFLICTS",
    "MAX_LIST",
    "PR_STATES",
    "PrState",
    "SECURITY_KEYWORDS",
    "changed_and_footprint",
    "footprint",
    "gh_status",
    "list_prs_json",
    "match_security_keywords",
    "parse_pr",
    "pr_json",
    "repo_info",
    "resolve_git_remote_repo_key",
    "resolve_git_sha",
    "triage_items",
    "triage_json",
    "triage_prompt",
    "triage_prs",
]

FIELDS = _PR_JSON_FIELDS + ",url"
MAX_LIST = 100
MAX_CONFLICTS = 50
PrState = Literal["open", "closed", "all"]
PR_STATES: tuple[str, ...] = ("open", "closed", "all")
_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9._/^~@{}][A-Za-z0-9._/^~@{}-]{0,127}$")
_ACTIONS = {
    "CI-FAIL": "Sửa CI trước khi review",
    "CHANGES-REQ": "Chờ tác giả sửa theo nhận xét",
    "DRAFT": "Bản nháp, chưa cần review",
    "APPROVED": "Đã được duyệt, có thể merge",
    "PENDING": "CI đang chạy, review được ngay",
    "READY": "Sẵn sàng review",
}


def resolve_git_sha(root: Path, ref: str = "HEAD") -> str | None:
    """Đọc SHA commit từ kho git cục bộ bằng `safe_git_cmd`/`safe_git_env`; trả None nếu không hợp lệ/không có git."""
    if not _SAFE_GIT_REF_RE.fullmatch(ref):
        return None
    if not (Path(root) / ".git").exists():
        return None
    try:
        out = run_captured(
            safe_git_cmd("rev-parse", "--verify", "--end-of-options", ref),
            cwd=Path(root),
            env=safe_git_env(),
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    sha = out.stdout.decode("utf-8", "replace").strip().lower()
    return sha if re.fullmatch(r"[0-9a-f]{40,64}", sha) else None


def resolve_git_remote_repo_key(root: Path) -> str | None:
    """Lấy `owner/repo` từ remote `origin` cục bộ bằng `safe_git_cmd`/`safe_git_env`."""
    if not (Path(root) / ".git").exists():
        return None
    try:
        out = run_captured(
            safe_git_cmd("config", "--get", "remote.origin.url"),
            cwd=Path(root),
            env=safe_git_env(),
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    raw = out.stdout.decode("utf-8", "replace").strip()
    m = re.search(r"[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?$", raw)
    return m.group(1) if m else None


def _json(root: Path, args: list[str]):
    try:
        return json.loads(gh.run_gh(root, args))
    except json.JSONDecodeError:
        raise gh.GhError("gh_failed", "đầu ra không phải JSON") from None


def repo_info(root: Path) -> dict:
    data = _json(root, ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"])
    return {"repo": data.get("nameWithOwner"),
            "default_branch": (data.get("defaultBranchRef") or {}).get("name") or "main"}


def gh_status(root: Path) -> dict:
    """Tab Pull request chỉ hiện khi `available`: có `gh`, đã đăng nhập và repo có remote GitHub."""
    try:
        info = repo_info(root)
    except gh.GhError as exc:
        return {"available": False, "reason": exc.code, "repo": None, "default_branch": None}
    return {"available": True, "reason": None, **info}


def parse_pr(item: dict, base: str) -> PRInfo:
    """`_parse_pr_dict` của graphify, nhưng `updatedAt` sai định dạng không làm hỏng cả danh sách."""
    try:
        return _parse_pr_dict(item, base)
    except (ValueError, TypeError, AttributeError):
        return _parse_pr_dict({**item, "updatedAt": None}, base)


def pr_json(pr: PRInfo, url: str | None = None, state: str | None = None) -> dict:
    status = state if state in ("CLOSED", "MERGED") else pr.status  # PR đã đóng/merge không được gán READY
    return {"number": pr.number, "title": pr.title, "branch": pr.branch, "base": pr.base_branch,
            "author": pr.author, "draft": pr.is_draft, "review": pr.review_decision or None, "ci": pr.ci_status,
            "updated_at": pr.updated_at.astimezone(UTC).isoformat().replace("+00:00", "Z"),
            "days_old": pr.days_old, "status": status, "url": url}


def changed_and_footprint(store: GraphStore, files: list[str]) -> tuple[set[str], set[str]]:
    """(nút của cả tệp đổi, nút đổi cộng vùng ảnh hưởng). Lấy cả tệp vì `gh pr list` không có khoảng dòng."""
    changed = map_to_nodes(store.conn, ChangeSet("git_head", None, [FileChange(f, "M") for f in files]))
    seeds = [n.id for n in changed] + [f"{f}#file" for f in sorted({n.file for n in changed if n.file})]
    impacted, _ = propagate(store.conn, seeds) if seeds else ([], False)
    ids = {n.id for n in changed}
    return ids, ids | {i.node.id for i in impacted}


def footprint(store: GraphStore, files: list[str]) -> set[str]:
    return changed_and_footprint(store, files)[1]


def _clusters_for_files(
    store: GraphStore,
    files: list[str],
    *,
    model: ModelGraph | None = None,
) -> list[int]:
    """Lấy danh sách `ma_khoi` (cụm cộng đồng) mà các tệp trong PR thuộc về."""
    clean = sorted({f for f in files if f})
    if not clean:
        return []
    marks = ",".join("?" * len(clean))
    rows = store.conn.execute(
        "SELECT DISTINCT n.ma_khoi FROM nut n"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE t.duong_dan_tuong_doi IN ({marks}) AND n.ma_khoi IS NOT NULL"
        " ORDER BY n.ma_khoi",
        clean,
    ).fetchall()
    out: list[int] = []
    for r in rows:
        cid = int(r[0])
        if model is not None and not model._allows_block(f"com:{cid}"):
            continue
        out.append(cid)
    return out


def _normalize_diffs_by_pr(
    diffs_by_pr: Mapping[int, str | list[DiffFile]] | None,
    *,
    model: ModelGraph | None = None,
) -> dict[int, list[DiffFile]]:
    if not diffs_by_pr:
        return {}
    allows = model.source.allows if model is not None else (lambda _: True)
    out: dict[int, list[DiffFile]] = {}
    for pr_num, raw in diffs_by_pr.items():
        parsed = parse_unified_diff(raw) if isinstance(raw, str) else list(raw)
        out[int(pr_num)] = [
            f for f in parsed
            if allows(f.path) and (f.old_path is None or allows(f.old_path))
        ]
    return out


def _hunk_overlap_between_diffs(
    files_a: list[DiffFile] | None,
    files_b: list[DiffFile] | None,
    shared_files: set[str],
) -> tuple[int, list[str]]:
    """Đếm số hunk chồng lấn thực sự giữa 2 PR (`sharedHunks`).

    Nếu có danh sách `DiffFile`, kiểm chồng lấn ở cấp khoảng dòng/hunk; nếu cùng tệp nhưng khác dòng, trả 0.
    Nếu chưa có diff chi tiết (`files_a is None or files_b is None`), chỉ đếm tệp trùng (`len(shared_files)`),
    tuyệt đối không cộng khống từ `sameCluster` hay vùng ảnh hưởng.
    """
    if not shared_files:
        return 0, []
    if files_a is None or files_b is None:
        return len(shared_files), []

    hunks_a: dict[str, list[tuple[int, int, str]]] = {}
    for f in files_a:
        for h in f.hunks:
            start = h.old_start
            end = start + max(h.old_lines, 1) - 1
            hunks_a.setdefault(f.path, []).append((start, end, h.hunk_digest))
            if f.old_path:
                hunks_a.setdefault(f.old_path, []).append((start, end, h.hunk_digest))

    hunks_b: dict[str, list[tuple[int, int, str]]] = {}
    for f in files_b:
        for h in f.hunks:
            start = h.old_start
            end = start + max(h.old_lines, 1) - 1
            hunks_b.setdefault(f.path, []).append((start, end, h.hunk_digest))
            if f.old_path:
                hunks_b.setdefault(f.old_path, []).append((start, end, h.hunk_digest))

    overlap_count = 0
    shared_digests: set[str] = set()
    for fp in sorted(shared_files):
        la = hunks_a.get(fp, [])
        lb = hunks_b.get(fp, [])
        if not la or not lb:
            # Tệp trùng nhưng không có hunk dòng (ví dụ đổi quyền/binary/toàn tệp): đếm 1 chồng lấn cấp tệp
            fa = next((x for x in files_a if x.path == fp or x.old_path == fp), None)
            fb = next((x for x in files_b if x.path == fp or x.old_path == fp), None)
            if fa is not None and fb is not None and (fa.status in ("D", "R") or fb.status in ("D", "R") or fa.binary or fb.binary):
                overlap_count += 1
            continue
        for sa, ea, da in la:
            matched = False
            for sb, eb, db in lb:
                if da == db or (sa <= eb and sb <= ea):
                    matched = True
                    shared_digests.add(da)
                    if db != da:
                        shared_digests.add(db)
            if matched:
                overlap_count += 1
    return overlap_count, sorted(shared_digests)


def build_conflict_matrix(
    store: GraphStore,
    prs: list[dict[str, Any]],
    marks: dict[int, tuple[set[str], set[str], set[str]]],
    *,
    diffs_by_pr: dict[int, list[DiffFile]] | None = None,
    model: ModelGraph | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Tách rõ `conflicts` (cùng tệp/nút đổi thật) và `conflict_matrix` (`sameCluster` vs `sharedHunks`)."""
    eligible = [p for p in prs if p["status"] not in ("WRONG-BASE", "CLOSED", "MERGED")]
    clusters_by_pr: dict[int, set[int]] = {
        p["number"]: set(_clusters_for_files(store, p.get("files") or [], model=model))
        for p in eligible
    }

    conflicts: list[dict[str, Any]] = []
    matrix: list[dict[str, Any]] = []
    for a, b in combinations(eligible, 2):
        na, nb = a["number"], b["number"]
        (fa, ca, ia), (fb, cb, ib) = marks[na], marks[nb]
        shared_files = fa & fb
        shared_changed = ca & cb
        shared_clusters = sorted(clusters_by_pr[na] & clusters_by_pr[nb])
        same_cluster = bool(shared_clusters)

        has_diff_pair = diffs_by_pr is not None and na in diffs_by_pr and nb in diffs_by_pr
        shared_hunks, shared_digests = _hunk_overlap_between_diffs(
            diffs_by_pr.get(na) if has_diff_pair and diffs_by_pr is not None else None,
            diffs_by_pr.get(nb) if has_diff_pair and diffs_by_pr is not None else None,
            shared_files,
        )
        if shared_files or shared_changed:
            conflicts.append({
                "a": na,
                "b": nb,
                "files": sorted(shared_files)[:20],
                "nodes": len(shared_changed),
                "related": len(ia & ib),
                "sameCluster": same_cluster,
                "sharedHunks": shared_hunks,
                "shared_clusters": shared_clusters,
                "advisory_only": False,
            })
        if same_cluster or shared_hunks > 0 or shared_files or shared_changed:
            matrix.append({
                "pr_a": na,
                "pr_b": nb,
                "sameCluster": same_cluster,
                "sharedHunks": shared_hunks,
                "shared_files": sorted(shared_files)[:20],
                "shared_clusters": shared_clusters,
                "shared_hunk_digests": shared_digests[:20],
                "advisory_only": bool(same_cluster and shared_hunks == 0 and not shared_files and not shared_changed),
            })

    conflicts.sort(key=lambda c: (-len(c["files"]), -c["nodes"], -c["related"], c["a"], c["b"]))
    matrix.sort(key=lambda c: (-c["sharedHunks"], -len(c["shared_files"]), -int(c["sameCluster"]), c["pr_a"], c["pr_b"]))
    return conflicts, matrix


def list_prs_json(
    store: GraphStore,
    root: Path,
    limit: int = 50,
    *,
    base: str | None = None,
    state: PrState = "open",
    wrong_base: bool | None = None,
    repo: str | None = None,
    model: ModelGraph | None = None,
    diffs_by_pr: Mapping[int, str | list[DiffFile]] | None = None,
) -> dict:
    """`model` (đường MCP / header model): bỏ tệp và nút bị loại khỏi AI trước khi đếm và so xung đột.

    H-03: kiểm cú pháp `repo`/`base` trước khi gọi `gh`, khoá `repo` khớp remote dự án (`cwd=root`).
    CH-19: hỗ trợ lọc theo `state` (`open|closed|all`), `base`, và `wrong_base` (`True`: chỉ PR sai nhánh gốc;
    `False`: ẩn PR sai nhánh gốc; `None`: giữ tất cả).
    """
    limit = max(1, min(limit, MAX_LIST))
    if state not in PR_STATES:
        raise ValueError(f"Trạng thái PR không hợp lệ: {state!r}; cho phép: {', '.join(PR_STATES)}")
    gh.check_repo_syntax(repo)
    base_filter = gh.branch_name(base)
    info = repo_info(root)
    gh.verify_repo(repo, info.get("repo"))
    target_base = base_filter or info["default_branch"]
    raw = _json(root, ["pr", "list", "--state", state, "--limit", str(limit), "--json", FIELDS + ",files"])
    raw_items = [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    norm_diffs = _normalize_diffs_by_pr(diffs_by_pr, model=model)
    prs: list[dict[str, Any]] = []
    marks: dict[int, tuple[set[str], set[str], set[str]]] = {}
    for item in raw_items:
        pr = parse_pr(item, target_base)
        is_wrong_base = pr.base_branch != target_base
        if wrong_base is True and not is_wrong_base:
            continue
        if wrong_base is False and is_wrong_base:
            continue
        files: list[str] = sorted({
            path for f in item.get("files") or []
            if isinstance(f, dict) and isinstance((path := f.get("path")), str) and path
        })
        if model is not None:
            files = [f for f in files if model.source.allows(f)]
        changed, nodes = changed_and_footprint(store, files)
        if model is not None:
            changed = {n for n in changed if model.allows_node(n)}
            nodes = {n for n in nodes if model.allows_node(n)}
        prs.append({**pr_json(pr, item.get("url"), item.get("state")), "files": files, "nodes_affected": len(nodes)})
        marks[pr.number] = (set(files), changed, nodes)

    conflicts, matrix = build_conflict_matrix(
        store,
        prs,
        marks,
        diffs_by_pr=norm_diffs if norm_diffs else None,
        model=model,
    )
    return {
        **info,
        "base": target_base,
        "state": state,
        "prs": prs,
        "conflicts": conflicts[:MAX_CONFLICTS],
        "conflict_matrix": matrix[:MAX_CONFLICTS],
        "conflicts_truncated": len(conflicts) > MAX_CONFLICTS,
        "truncated": len(raw_items) >= limit,
    }


def _load_app_arch_rules(
    store: GraphStore,
    data_dir: Path | None,
) -> tuple[dict[str, Any] | None, str | None]:
    pid = store.project_id()
    if not pid or data_dir is None:
        return None, None
    app_db = Path(data_dir) / "app.db"
    if not app_db.is_file():
        return None, None
    try:
        with closing(open_app_db(app_db, read_only=True)) as app_conn:
            rec = AppPrefsStore(app_conn).get_arch_rules(pid)
            return (rec["payload"] if rec is not None else None), None
    except (sqlite3.Error, ValueError, OSError) as exc:
        return None, f"Không đọc được luật kiến trúc từ app.db ({type(exc).__name__})"


def _incoming_caller_count(
    store: GraphStore,
    files: list[str],
    *,
    allows: Any = lambda _: True,
) -> int:
    clean = sorted({f for f in files if f and allows(f)})
    if not clean:
        return 0
    marks = ",".join("?" * len(clean))
    rows = store.conn.execute(
        "SELECT DISTINCT ns.id_nut, ts.duong_dan_tuong_doi"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh = 'CALLS' AND td.duong_dan_tuong_doi IN ({marks})"
        " AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi",
        clean,
    ).fetchall()
    return sum(1 for r in rows if allows(str(r[1])))


def _file_index_coverage(
    store: GraphStore,
    files: list[str],
) -> tuple[int, int, list[str], list[str]]:
    """Trả `(total_files_in_db, indexed_pr_code_files, unindexed_code_files, parse_error_files)`."""
    total_db = int(store.conn.execute("SELECT count(*) FROM tep").fetchone()[0])
    code_files = [
        f for f in files
        if (lang := language_of(f)) is not None and lang not in CONFIG_LANGUAGES
    ]
    if not code_files:
        return total_db, 0, [], []
    marks = ",".join("?" * len(code_files))
    indexed = {
        str(r[0])
        for r in store.conn.execute(
            f"SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi IN ({marks})",
            code_files,
        )
    }
    err_files = sorted({
        str(r[0])
        for r in store.conn.execute(
            "SELECT t.duong_dan_tuong_doi FROM loi_phan_tich l"
            " JOIN tep t ON t.ma_tep = l.ma_tep"
            f" WHERE t.duong_dan_tuong_doi IN ({marks})",
            code_files,
        )
    })
    unindexed = [f for f in code_files if f not in indexed]
    return total_db, len(indexed), unindexed, err_files


def _score_scope_factor(
    files: list[str],
    total_db: int,
    nodes_affected: int,
    impact_report: Any,
    *,
    is_format_only: bool,
    is_lockfile_only: bool,
) -> dict[str, Any]:
    if not files or total_db == 0:
        return {
            "factor": "scope",
            "label": "Phạm vi & blast radius",
            "contribution": None,
            "measured": False,
            "reason": "Chưa có danh sách tệp PR hoặc đồ thị dự án chưa được lập chỉ mục",
            "relative_paths": files[:20],
        }
    if is_format_only:
        scope_score = 0.5
        scope_reason = f"Chỉ thay đổi định dạng trên {len(files)} tệp (blast radius không đổi)"
    elif is_lockfile_only:
        scope_score = min(5.0, round(len(files) * 1.5, 2))
        scope_reason = f"Chỉ cập nhật lockfile ({len(files)} tệp)"
    else:
        impacted_cnt = len(impact_report.impacted) if impact_report is not None else nodes_affected
        effective_nodes = max(nodes_affected, impacted_cnt)
        scope_score = min(25.0, round(len(files) * 1.5 + min(effective_nodes, 40) * 0.4, 2))
        scope_reason = f"Chạm {len(files)} tệp, lan tới {effective_nodes} nút trên đồ thị"
    return {
        "factor": "scope",
        "label": "Phạm vi & blast radius",
        "contribution": scope_score,
        "measured": True,
        "reason": scope_reason,
        "relative_paths": files[:20],
    }


def _score_callers_factor(
    store: GraphStore,
    files: list[str],
    total_db: int,
    *,
    is_noise_only: bool,
    contracts: dict[str, Any] | None,
    reversed_files: set[str],
    allows: Any,
) -> dict[str, Any]:
    if total_db == 0 or not files:
        return {
            "factor": "callers",
            "label": "Caller & hợp đồng API",
            "contribution": None,
            "measured": False,
            "reason": "Chưa đo được caller do thiếu chỉ mục đồ thị hoặc danh sách tệp",
        }
    if is_noise_only:
        return {
            "factor": "callers",
            "label": "Caller & hợp đồng API",
            "contribution": 0.0,
            "measured": True,
            "reason": "Hunk chỉ sửa format/lockfile, không làm gãy chữ ký",
            "relative_paths": [],
        }
    caller_cnt = _incoming_caller_count(store, files, allows=allows)
    breaking_cnt = int(contracts["breaking_count"]) if contracts is not None else 0
    fail_closed_cnt = len(contracts.get("uncertain_contracts") or []) if contracts is not None else 0
    callers_score = min(
        40.0,
        round(breaking_cnt * 28.0 + fail_closed_cnt * 12.0 + len(reversed_files) * 10.0 + min(caller_cnt, 10) * 1.5, 2),
    )
    parts: list[str] = []
    if breaking_cnt:
        parts.append(f"{breaking_cnt} thay đổi gãy chữ ký/xóa symbol")
    if fail_closed_cnt:
        parts.append(f"{fail_closed_cnt} hợp đồng động cần rà soát")
    if reversed_files:
        parts.append(f"{len(reversed_files)} tệp đảo chiều cạnh")
    if caller_cnt:
        parts.append(f"{caller_cnt} caller từ tệp khác")
    return {
        "factor": "callers",
        "label": "Caller & hợp đồng API",
        "contribution": callers_score,
        "measured": True,
        "reason": "; ".join(parts) if parts else "Không phát hiện gãy hợp đồng hay caller bị ảnh hưởng",
        "relative_paths": sorted(reversed_files)[:20],
    }


def _score_security_factor(
    root: Path,
    files: list[str],
    arch_violations: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    if not files:
        return {
            "factor": "security_path",
            "label": "Vùng nhạy cảm & luật kiến trúc",
            "contribution": None,
            "measured": False,
            "reason": "Chưa có đường dẫn tệp PR để kiểm tra từ khóa bảo mật",
        }
    sec_files: list[str] = []
    matched_kws: set[str] = set()
    for fpath in files:
        kws = match_security_keywords(fpath, repo_root=root)
        if kws:
            sec_files.append(fpath)
            matched_kws.update(kws)
    viols = arch_violations or []
    sec_score = min(25.0, round(len(sec_files) * 12.5 + len(viols) * 6.0, 2))
    sec_parts: list[str] = []
    if sec_files:
        sec_parts.append(f"{len(sec_files)} tệp khớp từ khóa bảo mật ({', '.join(sorted(matched_kws)[:5])})")
    if viols:
        sec_parts.append(f"{len(viols)} vi phạm luật kiến trúc")
    return {
        "factor": "security_path",
        "label": "Vùng nhạy cảm & luật kiến trúc",
        "contribution": sec_score,
        "measured": True,
        "reason": "; ".join(sec_parts) if sec_parts else "Không chạm đường dẫn nhạy cảm hay luật kiến trúc",
        "relative_paths": sec_files[:20],
    }


def _score_tests_factor(
    files: list[str],
    safe_diffs: list[DiffFile] | None,
    impact_report: Any,
    *,
    is_noise_only: bool,
    cov_known: bool,
) -> dict[str, Any]:
    code_non_test = [
        f for f in files
        if (lang := language_of(f)) is not None and lang not in CONFIG_LANGUAGES and not is_test_path(f)
    ]
    pr_has_tests = any(is_test_path(f) for f in files)
    if is_noise_only or not code_non_test:
        return {
            "factor": "tests",
            "label": "Thiếu kiểm thử",
            "contribution": 0.0,
            "measured": True,
            "reason": "Không đổi mã logic cần kiểm thử bổ sung",
        }
    if not cov_known and not pr_has_tests:
        return {
            "factor": "tests",
            "label": "Thiếu kiểm thử",
            "contribution": None,
            "measured": False,
            "reason": "Chưa có dữ liệu liên kết kiểm thử (TESTED_BY/tệp test) trong đồ thị",
        }
    deleted_set = {f.path for f in (safe_diffs or []) if f.status == "D"}
    gaps = [n for n in (impact_report.test_gaps if impact_report is not None else []) if n.file not in deleted_set]
    if gaps and not pr_has_tests:
        test_score = min(25.0, round(len(gaps) * 10.0, 2))
        test_reason = f"{len(gaps)} symbol thay đổi thiếu test và PR không kèm cập nhật test"
    elif not pr_has_tests and impact_report is not None and not impact_report.tests:
        test_score = 12.0
        test_reason = "Không tìm thấy test liên quan tới mã thay đổi"
    elif gaps:
        test_score = min(15.0, round(len(gaps) * 5.0, 2))
        test_reason = f"Còn {len(gaps)} symbol thay đổi chưa có liên kết TESTED_BY"
    else:
        test_score = 0.0
        test_reason = "Có kiểm thử liên quan hoặc PR đã bổ sung tệp test"
    return {
        "factor": "tests",
        "label": "Thiếu kiểm thử",
        "contribution": test_score,
        "measured": True,
        "reason": test_reason,
    }


def _score_overlap_factor(overlap_hunks: int, same_cluster: bool) -> dict[str, Any]:
    if overlap_hunks > 0:
        ov_score = min(15.0, round(overlap_hunks * 6.0, 2))
        ov_reason = f"Chồng {overlap_hunks} hunk/tệp với PR đang mở khác"
    elif same_cluster:
        ov_score = 0.0
        ov_reason = "Cùng cụm kiến trúc (chỉ gợi ý), không chồng hunk hay dòng"
    else:
        ov_score = 0.0
        ov_reason = "Không chồng lấn hunk với PR khác"
    return {
        "factor": "overlap",
        "label": "Chồng lấn hunk với PR khác",
        "contribution": ov_score,
        "measured": True,
        "reason": ov_reason,
    }


def _score_coverage_factor(
    files: list[str],
    total_db: int,
    indexed_count: int,
    unindexed_code: list[str],
    parse_error_files: list[str],
) -> dict[str, Any]:
    if not files or total_db == 0 or unindexed_code or parse_error_files:
        reasons: list[str] = []
        if total_db == 0:
            reasons.append("đồ thị chưa lập chỉ mục")
        if unindexed_code:
            reasons.append(f"{len(unindexed_code)} tệp mã chưa có trong đồ thị")
        if parse_error_files:
            reasons.append(f"{len(parse_error_files)} tệp có lỗi phân tích cú pháp")
        if not files:
            reasons.append("thiếu danh sách tệp")
        return {
            "factor": "coverage",
            "label": "Độ phủ dữ liệu đồ thị",
            "contribution": None,
            "measured": False,
            "reason": "Chưa đo đủ: " + ", ".join(reasons),
            "relative_paths": (unindexed_code + parse_error_files)[:20],
        }
    return {
        "factor": "coverage",
        "label": "Độ phủ dữ liệu đồ thị",
        "contribution": 0.0,
        "measured": True,
        "reason": f"Đã lập chỉ mục đầy đủ {indexed_count} tệp mã liên quan",
    }


def compute_pr_risk_breakdown(
    store: GraphStore,
    root: Path,
    pr_item: dict[str, Any],
    *,
    diff_files: list[DiffFile] | None = None,
    overlap_hunks: int = 0,
    same_cluster: bool = False,
    arch_violations: list[dict[str, Any]] | None = None,
    has_test_cov: bool | None = None,
    model: ModelGraph | None = None,
) -> dict[str, Any]:
    """Tính `risk_breakdown` minh bạch từng thành phần; tách chưa đo khỏi mức rủi ro thấp."""
    allows = model.source.allows if model is not None else (lambda _: True)
    raw_files = list(pr_item.get("files") or [])
    if not raw_files and diff_files:
        raw_files = sorted({f.path for f in diff_files})
    files = [f for f in raw_files if allows(f)]

    safe_diffs = (
        [f for f in diff_files if allows(f.path) and (f.old_path is None or allows(f.old_path))]
        if diff_files is not None
        else None
    )
    hunk_kinds = [classify_hunk(h) for df in (safe_diffs or ()) for h in df.hunks]
    is_format_only = bool(hunk_kinds) and all(k == "format" for k in hunk_kinds)
    is_lockfile_only = bool(hunk_kinds) and all(k == "lockfile" for k in hunk_kinds)
    is_noise_only = is_format_only or is_lockfile_only

    total_db, indexed_count, unindexed_code, parse_error_files = _file_index_coverage(store, files)
    nodes_affected = int(pr_item.get("nodes_affected") or 0)
    cs = (
        to_changeset(safe_diffs)
        if (safe_diffs is not None and not is_noise_only)
        else ChangeSet("git_head", None, [FileChange(f, "M") for f in files])
    )
    impact_report = analyze(store.conn, cs) if (files and total_db > 0 and not is_noise_only) else None
    contracts = (
        analyze_pr_contracts(store, safe_diffs, source=model.source if model is not None else None)
        if safe_diffs is not None
        else None
    )
    reversed_files = (
        detect_reversed_edge_files(store, safe_diffs, source=model.source if model is not None else None)
        if safe_diffs is not None
        else set()
    )
    cov_known = _has_test_coverage_data(store.conn) if has_test_cov is None else has_test_cov

    breakdown = [
        _score_scope_factor(
            files, total_db, nodes_affected, impact_report,
            is_format_only=is_format_only, is_lockfile_only=is_lockfile_only,
        ),
        _score_callers_factor(
            store, files, total_db,
            is_noise_only=is_noise_only, contracts=contracts, reversed_files=reversed_files, allows=allows,
        ),
        _score_security_factor(root, files, arch_violations),
        _score_tests_factor(files, safe_diffs, impact_report, is_noise_only=is_noise_only, cov_known=cov_known),
        _score_overlap_factor(overlap_hunks, same_cluster),
        _score_coverage_factor(files, total_db, indexed_count, unindexed_code, parse_error_files),
    ]

    measured_items = [b for b in breakdown if b["measured"] and b["contribution"] is not None]
    unmeasured_factors = [str(b["factor"]) for b in breakdown if not b["measured"]]
    core_unmeasured = all(
        b["factor"] in ("scope", "callers", "coverage") and not b["measured"]
        for b in breakdown
        if b["factor"] in ("scope", "callers", "coverage")
    )

    if not measured_items or (core_unmeasured and total_db == 0):
        priority_score: float | None = None
        risk_level = "UNMEASURED"
    else:
        priority_score = round(sum(float(b["contribution"]) for b in measured_items), 2)
        breaking_cnt = int(contracts["breaking_count"]) if contracts is not None else 0
        if priority_score >= 60.0 or (breaking_cnt > 0 and priority_score >= 45.0):
            risk_level = "CRITICAL"
        elif priority_score >= 35.0:
            risk_level = "HIGH"
        elif priority_score >= 15.0:
            risk_level = "MEDIUM"
        else:
            risk_level = "LOW"

    return {
        "priority_score": priority_score,
        "risk_level": risk_level,
        "risk_breakdown": breakdown,
        "unmeasured_factors": unmeasured_factors,
        "contracts": contracts,
    }


def triage_prs(
    store: GraphStore,
    root: Path,
    limit: int = 50,
    *,
    base: str | None = None,
    state: PrState = "open",
    wrong_base: bool | None = None,
    repo: str | None = None,
    model: ModelGraph | None = None,
    listing: dict[str, Any] | None = None,
    diffs_by_pr: Mapping[int, str | list[DiffFile]] | None = None,
    fetch_diffs: bool = False,
    data_dir: Path | None = None,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
    allow_degraded_availability: bool = False,
) -> dict[str, Any]:
    """Xếp hạng PR theo thành phần rủi ro minh bạch và ma trận xung đột (`G038 G05`).

    Fail-closed khi thiếu `gh` hoặc sai remote (`GhError`/`ValueError` trừ khi bật rõ
    `allow_degraded_availability=True`, khi đó luôn đánh dấu `availability.available = False`).
    """
    norm_diffs = _normalize_diffs_by_pr(diffs_by_pr, model=model)
    if listing is None:
        try:
            listing = list_prs_json(
                store,
                root,
                limit,
                base=base,
                state=state,
                wrong_base=wrong_base,
                repo=repo,
                model=model,
                diffs_by_pr=norm_diffs if norm_diffs else None,
            )
        except (gh.GhError, ValueError) as exc:
            if not allow_degraded_availability:
                raise
            reason = exc.code if isinstance(exc, gh.GhError) else "remote_mismatch"
            if isinstance(exc, gh.GhError):
                safe_error = exc.api_error(for_model=model is not None).message
            else:
                safe_error = str(exc)
            return {
                "repo": None,
                "base": base or "main",
                "availability": {
                    "available": False,
                    "reason": reason,
                    "repo": None,
                    "default_branch": None,
                    "error": safe_error,
                },
                "local_diff_available": (Path(root) / ".git").exists(),
                "items": [],
                "conflict_matrix": [],
                "truncated": False,
                "warnings": [safe_error],
            }

    prs = list(listing.get("prs") or [])
    eligible = [p for p in prs if p["status"] not in ("WRONG-BASE", "STALE", "CLOSED", "MERGED")]

    if fetch_diffs:
        allows = model.source.allows if model is not None else (lambda _: True)
        for p in eligible:
            pnum = int(p["number"])
            if pnum not in norm_diffs:
                raw_diff = gh.run_gh(root, ["pr", "diff", "--", str(pnum)])
                norm_diffs[pnum] = [
                    f for f in parse_unified_diff(raw_diff)
                    if allows(f.path) and (f.old_path is None or allows(f.old_path))
                ]

    # Dựng lại ma trận xung đột khi có `diffs_by_pr` hoặc `fetch_diffs` hoặc `listing` truyền trực tiếp.
    marks: dict[int, tuple[set[str], set[str], set[str]]] = {}
    for p in prs:
        pfiles = list(p.get("files") or [])
        changed, nodes = changed_and_footprint(store, pfiles)
        if model is not None:
            changed = {n for n in changed if model.allows_node(n)}
            nodes = {n for n in nodes if model.allows_node(n)}
        marks[int(p["number"])] = (set(pfiles), changed, nodes)

    _, matrix = build_conflict_matrix(
        store,
        prs,
        marks,
        diffs_by_pr=norm_diffs if norm_diffs else None,
        model=model,
    )

    overlap_by_pr: dict[int, int] = {}
    same_cluster_by_pr: dict[int, bool] = {}
    for cell in matrix:
        pa, pb = int(cell["pr_a"]), int(cell["pr_b"])
        sh = int(cell["sharedHunks"])
        sc = bool(cell["sameCluster"])
        overlap_by_pr[pa] = overlap_by_pr.get(pa, 0) + sh
        overlap_by_pr[pb] = overlap_by_pr.get(pb, 0) + sh
        if sc:
            same_cluster_by_pr[pa] = True
            same_cluster_by_pr[pb] = True

    warnings: list[str] = []
    arch_rules_err: str | None = None
    if rule_set is not None:
        effective_rules: dict[str, Any] | list[dict[str, Any]] | None = rule_set
    else:
        effective_rules, arch_rules_err = _load_app_arch_rules(store, data_dir)
        if arch_rules_err is not None:
            warnings.append(arch_rules_err)

    arch_viols_all: list[dict[str, Any]] = []
    if effective_rules is not None:
        arch_res = check_arch_rules(
            store.conn,
            effective_rules,
            source=model.source if model is not None else None,
        )
        arch_viols_all = list(arch_res.get("violations") or [])

    has_test_cov = _has_test_coverage_data(store.conn)
    items: list[dict[str, Any]] = []
    for p in eligible:
        pnum = int(p["number"])
        pfiles_set = set(p.get("files") or [])
        pr_arch_viols = [
            v for v in arch_viols_all
            if (v.get("from_file") in pfiles_set) or (v.get("to_file") in pfiles_set)
        ]
        risk_info = compute_pr_risk_breakdown(
            store,
            root,
            p,
            diff_files=norm_diffs.get(pnum),
            overlap_hunks=overlap_by_pr.get(pnum, 0),
            same_cluster=same_cluster_by_pr.get(pnum, False),
            arch_violations=pr_arch_viols,
            has_test_cov=has_test_cov,
            model=model,
        )
        items.append({
            "pr": p,
            "priority_score": risk_info["priority_score"],
            "priority_rank": 0,
            "risk_level": risk_info["risk_level"],
            "risk_breakdown": risk_info["risk_breakdown"],
            "unmeasured_factors": risk_info["unmeasured_factors"],
            "action": _ACTIONS.get(p["status"], "Sẵn sàng review"),
            "arch_rule_violations": pr_arch_viols,
        })

    items.sort(
        key=lambda it: (
            -(float(it["priority_score"]) if it["priority_score"] is not None else -1.0),
            _STATUS_ORDER.index(it["pr"]["status"]) if it["pr"]["status"] in _STATUS_ORDER else 99,
            int(it["pr"]["number"]),
        )
    )
    for rank, it in enumerate(items, start=1):
        it["priority_rank"] = rank

    out: dict[str, Any] = {
        "repo": listing.get("repo"),
        "base": listing.get("base") or "main",
        "availability": {
            "available": True,
            "reason": None,
            "repo": listing.get("repo"),
            "default_branch": listing.get("default_branch") or listing.get("base") or "main",
        },
        "local_diff_available": (Path(root) / ".git").exists(),
        "skipped": len(prs) - len(eligible),
        "items": items,
        "conflict_matrix": matrix[:MAX_CONFLICTS],
        "truncated": bool(listing.get("truncated")),
        "warnings": warnings,
    }
    if arch_rules_err is not None:
        out["arch_rules_error"] = arch_rules_err
    return out


def triage_json(listing: dict) -> dict:
    """Xếp hàng review theo luật, không gọi LLM. Bỏ PR sai nhánh gốc, PR cũ và PR đã đóng/merge."""
    ranked = sorted((p for p in listing["prs"] if p["status"] not in ("WRONG-BASE", "STALE", "CLOSED", "MERGED")),
                    key=lambda p: (_STATUS_ORDER.index(p["status"]), p["nodes_affected"], p["number"]))
    return {"base": listing["base"], "method": "rules", "skipped": len(listing["prs"]) - len(ranked),
            "ranked": [{"number": p["number"], "title": p["title"], "status": p["status"], "ci": p["ci"],
                        "review": p["review"], "days_old": p["days_old"], "author": p["author"],
                        "nodes_affected": p["nodes_affected"], "action": _ACTIONS[p["status"]]} for p in ranked]}


def triage_items(triage: dict) -> list[dict]:
    """Hàng PR của `triage_json` theo dạng `prs` của job semantic `pr_triage` (W9): chỉ metadata, không có mã."""
    return [{"number": p["number"], "title": p["title"][:500], "status": p["status"], "ci": p["ci"] or "",
             "review": p["review"] or "", "age_days": max(0, p["days_old"]), "author": (p["author"] or "")[:100],
             "blast_radius": f"{p['nodes_affected']} nodes"} for p in triage["ranked"][:200]]


def triage_prompt(triage: dict) -> str:
    """Điểm móc cho job `semantic` với `targets="pr_triage"` (W9): prompt giống `triage_with_opus` của graphify.
    Engine không tự gọi LLM ở đây."""
    lines = [f"PR #{p['number']} [{p['status']}] CI={p['ci']} review={p['review'] or 'none'} age={p['days_old']}d "
             f"author={p['author']} blast_radius={p['nodes_affected']} nodes\n  title: {p['title']}"
             for p in triage["ranked"]]
    return ("You are a senior engineer helping triage a PR review queue. Given these open PRs, rank them by review "
            "priority for the repo maintainer. For each PR give: priority number, one sentence on what action to take "
            "and why. Be direct and specific. Format each as: #<number> — <action>.\n\n" + "\n\n".join(lines))
