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
from datetime import UTC
from itertools import combinations
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.adapters.graphify.serve import _PR_JSON_FIELDS, _STATUS_ORDER, PRInfo, _parse_pr_dict

from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.impact.analyze import map_to_nodes, propagate
from nexgraph_engine.analysis.prs import gh
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.storage.store.graph_store import GraphStore

FIELDS = _PR_JSON_FIELDS + ",url"
MAX_LIST = 100
MAX_CONFLICTS = 50
PrState = Literal["open", "closed", "all"]
PR_STATES: tuple[str, ...] = ("open", "closed", "all")
_ACTIONS = {
    "CI-FAIL": "Sửa CI trước khi review",
    "CHANGES-REQ": "Chờ tác giả sửa theo nhận xét",
    "DRAFT": "Bản nháp, chưa cần review",
    "APPROVED": "Đã được duyệt, có thể merge",
    "PENDING": "CI đang chạy, review được ngay",
    "READY": "Sẵn sàng review",
}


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
    # Xung đột = cùng tệp hoặc cùng nút đổi trực tiếp. Trùng vùng ảnh hưởng chỉ là điểm "liên quan": qua các nút hub,
    # gần như mọi cặp PR đều trùng, nên không dùng để báo xung đột.
    conflicts: list[dict[str, Any]] = []
    for a, b in combinations([p for p in prs if p["status"] not in ("WRONG-BASE", "CLOSED", "MERGED")], 2):
        (fa, ca, ia), (fb, cb, ib) = marks[a["number"]], marks[b["number"]]
        shared_files, shared_changed = fa & fb, ca & cb
        if shared_files or shared_changed:
            conflicts.append({"a": a["number"], "b": b["number"], "files": sorted(shared_files)[:20],
                              "nodes": len(shared_changed), "related": len(ia & ib)})
    conflicts.sort(key=lambda c: (-len(c["files"]), -c["nodes"], -c["related"], c["a"], c["b"]))
    return {**info, "base": target_base, "state": state, "prs": prs, "conflicts": conflicts[:MAX_CONFLICTS],
            "conflicts_truncated": len(conflicts) > MAX_CONFLICTS, "truncated": len(raw_items) >= limit}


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
