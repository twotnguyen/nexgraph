"""Luồng P4 & bảo mật H-03:
- Dự án dựng bằng đường nhóm (`built_with_legacy`) luôn đi nhánh SQLite trên MCP, bỏ qua `.nexgraph/graph.json`.
- Cả 3 tool PR (`list_prs`, `get_pr_impact`, `triage_prs`) đi qua `analysis/prs/` cho cả hai đường:
  1) `gh` luôn chạy với `cwd=root`;
  2) chỉ chấp nhận `repo` khớp remote của dự án (chặn `[HOST/]OWNER/REPO`, repo khác, flag);
  3) chèn `--` trước tham số người dùng (`pr view --json ... -- <n>`, `pr diff -- <n>`).
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.analysis.prs import gh
from nexgraph_engine.interfaces.mcp.server import build_server

FIXTURES = Path(__file__).parents[1] / "fixtures"
GH_FIX = FIXTURES / "gh"


def _call_mcp(server, name: str, args: dict):
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return await client.call_tool(name, args)

    return anyio.run(run)


def _json_payload(result) -> dict:
    assert not result.isError, [getattr(c, "text", "") for c in result.content]
    text = "\n".join(getattr(c, "text", "") for c in result.content)
    return json.loads(text)


def _install_gh_spy(monkeypatch, repo_name: str = "acme/demo") -> list[tuple[Path, list[str]]]:
    calls: list[tuple[Path, list[str]]] = []
    repo_view = json.dumps({"nameWithOwner": repo_name, "defaultBranchRef": {"name": "main"}})
    pr_list = (GH_FIX / "pr_list.json").read_text("utf-8").replace("{RECENT}", "2026-12-07T00:00:00Z")
    pr_view = json.dumps({
        "number": 8, "title": "Fix greet", "state": "OPEN", "headRefName": "feat/greet",
        "baseRefName": "main", "author": {"login": "dev"}, "isDraft": False,
        "reviewDecision": "APPROVED", "statusCheckRollup": [], "updatedAt": "2026-12-07T00:00:00Z",
        "url": f"https://github.com/{repo_name}/pull/8",
    })
    pr_diff = (
        "diff --git a/app.py b/app.py\n--- a/app.py\n+++ a/app.py\n"
        "@@ -1,2 +1,2 @@\n-def greet(name):\n+def greet(name: str):\n"
    )

    def fake_run_gh(root: Path, args: list[str], timeout: float = gh.TIMEOUT) -> str:
        calls.append((Path(root), list(args)))
        if args[:2] == ["repo", "view"]:
            return repo_view
        if args[:2] == ["pr", "list"]:
            return pr_list
        if args[:2] == ["pr", "view"]:
            return pr_view
        if args[:2] == ["pr", "diff"]:
            return pr_diff
        raise gh.GhError("gh_failed", " ".join(args))

    monkeypatch.setattr(gh, "run_gh", fake_run_gh)
    return calls


def test_p4_legacy_project_always_uses_sqlite_ignoring_graph_json(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = tmp_path / "legacy_mcp_app"
    shutil.copytree(FIXTURES / "graphify_import_app", root)

    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=60)
    assert job["state"] == "done" and job["result"]["pipeline"] == "legacy", job
    # P2 đã tạo sẵn .nexgraph/graph.json nhưng MCP phải bỏ qua và đi nhánh SQLite.
    assert (root / ".nexgraph" / "graph.json").is_file()
    assert (root / ".nexgraph" / "legacy-build").is_file()

    server = build_server(root, tmp_path / "appdata")

    # 1. graph_stats trả JSON của NexGraph (có nodes_by_kind, edges_by_type), không phải text vendor "Nodes: ..."
    stats = _json_payload(_call_mcp(server, "graph_stats", {}))
    assert "nodes_by_kind" in stats and "edges_by_type" in stats, stats

    # 2. get_node trả JSON của NexGraph theo id SQLite, kể cả khi truyền project_path là chính dự án.
    node_id = "app.py::greet#function"
    node = _json_payload(_call_mcp(server, "get_node", {"node_id": node_id}))
    assert node["id"] == node_id and node["kind"] == "function", node
    node_with_path = _json_payload(_call_mcp(server, "get_node", {"node_id": node_id, "project_path": str(root)}))
    assert node_with_path["id"] == node_id

    # 3. get_neighbors, god_nodes, query_graph, shortest_path trả JSON SQLite.
    hood = _json_payload(_call_mcp(server, "get_neighbors", {"node_id": node_id}))
    assert "nodes" in hood and "edges" in hood

    gods_res = _call_mcp(server, "god_nodes", {"top_n": 5})
    assert not gods_res.isError
    gods = [json.loads(c.text) for c in gods_res.content]
    assert gods and all("node" in item and "degree" in item for item in gods), gods

    asked = _json_payload(_call_mcp(server, "query_graph", {"question": "greet"}))
    assert "seeds" in asked and "nodes" in asked

    # 4. project_path trỏ ra thư mục khác vẫn bị chặn.
    other = tmp_path / "other_project"
    other.mkdir()
    bad = _call_mcp(server, "get_node", {"node_id": node_id, "project_path": str(other)})
    assert bad.isError


@pytest.mark.parametrize("pipeline", ["legacy", "graphify"])
def test_h03_pr_tools_enforce_cwd_repo_and_double_dash_on_both_pipelines(api, tmp_path, monkeypatch, pipeline):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", pipeline)
    root = tmp_path / f"h03_{pipeline}"
    shutil.copytree(FIXTURES / "graphify_import_app", root)

    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=180)
    assert job["state"] == "done" and job["result"]["pipeline"] == pipeline, job
    assert (root / ".nexgraph" / "graph.json").is_file()

    # Đảm bảo nhánh vendor `graphify.prs._gh` tuyệt đối không được gọi (nếu bị gọi sẽ nổ ngay).
    import graphify.prs as vendor_prs

    monkeypatch.setattr(vendor_prs, "_gh", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("H-03: vendor _gh called!")))
    monkeypatch.setattr(vendor_prs, "fetch_prs", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("H-03: vendor fetch_prs called!")))

    calls = _install_gh_spy(monkeypatch, repo_name="acme/demo")
    server = build_server(root, tmp_path / "appdata")
    resolved_root = root.resolve()

    # 1. Gọi bình thường (không truyền repo) và truyền repo khớp remote dự án (không phân biệt hoa/thường).
    listing = _json_payload(_call_mcp(server, "list_prs", {"repo": "ACME/demo"}))
    assert listing["repo"] == "acme/demo" and len(listing["prs"]) > 0

    triage = _json_payload(_call_mcp(server, "triage_prs", {"base": "main", "repo": "acme/demo"}))
    assert triage["base"] == "main" and "ranked" in triage

    impact = _json_payload(_call_mcp(server, "get_pr_impact", {"pr_number": 8, "repo": "acme/demo"}))
    assert impact["pr"]["number"] == 8 and "changed_files" in impact

    # Kiểm điều kiện 1: mọi lệnh gh chạy với cwd == root.
    assert calls, "phải gọi gh.run_gh"
    assert all(cwd.resolve() == resolved_root for cwd, _ in calls), calls

    # Kiểm điều kiện 3: chèn `--` trước tham số người dùng (số PR) cho `pr view` và `pr diff`.
    pr_views = [argv for _, argv in calls if argv[:2] == ["pr", "view"]]
    pr_diffs = [argv for _, argv in calls if argv[:2] == ["pr", "diff"]]
    assert pr_views and all("--" in argv and argv[argv.index("--") + 1] == "8" for argv in pr_views), pr_views
    assert pr_diffs and all("--" in argv and argv[argv.index("--") + 1] == "8" for argv in pr_diffs), pr_diffs
    # Không truyền --repo vào argv (gh chạy trực tiếp trong cwd=root của dự án).
    assert not any("--repo" in argv for _, argv in calls), calls

    # Kiểm điều kiện 2: từ chối mọi `repo` khác remote dự án / có host / flag injection; không gọi `gh pr ...`.
    bad_repos = [
        "evil/other",
        "attacker.example.com/acme/demo",
        "--hostname=evil.example",
        "-R",
        "acme/demo --web",
    ]
    for bad_repo in bad_repos:
        calls.clear()
        for tool_name, tool_args in (
            ("list_prs", {"repo": bad_repo}),
            ("triage_prs", {"repo": bad_repo}),
            ("get_pr_impact", {"pr_number": 8, "repo": bad_repo}),
        ):
            res = _call_mcp(server, tool_name, tool_args)
            assert res.isError, (pipeline, tool_name, bad_repo, res.content)
        # Không được phép chạy bất kỳ lệnh `gh pr ...` nào khi repo bị từ chối.
        assert not any(argv[:1] == ["pr"] for _, argv in calls), (bad_repo, calls)

    # Từ chối `base` có dấu hiệu flag/ký tự lạ trước khi gọi `gh pr ...`.
    for bad_base in ("--state=closed", "-L", "main;echo", "a..b"):
        calls.clear()
        res = _call_mcp(server, "list_prs", {"base": bad_base})
        assert res.isError, (bad_base, res.content)
        assert calls == [], (bad_base, calls)


def test_h03_run_gh_executes_with_cwd_root(tmp_path, monkeypatch):
    seen: list[tuple[list[str], Path]] = []

    def fake_run_captured(argv, *, cwd, timeout):
        seen.append((list(argv), Path(cwd)))
        return subprocess.CompletedProcess(argv, 0, stdout=b"{}", stderr=b"")

    monkeypatch.setattr(gh, "find_gh", lambda: "/usr/bin/gh")
    monkeypatch.setattr(gh, "run_captured", fake_run_captured)

    out = gh.run_gh(tmp_path, ["repo", "view", "--json", "nameWithOwner"])
    assert out == "{}"
    assert seen == [(["/usr/bin/gh", "repo", "view", "--json", "nameWithOwner"], tmp_path)]
