"""Ba đường đọc dùng chung nguồn đã index, đổi quyền mà không index lại."""
import io
import json
import os

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

import gh_fake
from nexgraph_engine.analysis import policy
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload

MODEL = {"X-NexGraph-Audience": "model"}
AST = {"pattern": "emit($ARG)"}
PUBLIC = "visible.py"
HIDDEN = "withheld.py"


@pytest.fixture
def project(api, tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    diff = ""
    for name, marker in [(PUBLIC, "PUBLIC_OK"), (HIDDEN, "PRIVATE_MARKER")]:
        (root / name).write_bytes(f"def work():\n    emit('{marker}')\n".encode())
        diff += (f"diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n"
                 "@@ -2 +2 @@\n-    emit(old)\n+    emit(new)\n")
    view = json.loads(gh_fake.fixture("pr_list.json"))[0]
    gh_fake.install(monkeypatch, {("pr", "view", "1"): json.dumps(view), ("pr", "diff", "1"): diff})
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    rules = root / ".nexgraph" / "rules"
    rules.mkdir(parents=True, exist_ok=True)
    (rules / "emit.yml").write_text("id: audit\npattern: emit($ARG)\n")
    (root / ".gitignore").write_text(HIDDEN + "\n")
    return root, f"/v1/projects/{pid}", build_server(root, tmp_path / "appdata", file_guard="strict")


def test_private_source_absent_after_filter(api, project, caplog):
    root, prefix, server = project
    assert "PRIVATE_MARKER" in api.get(prefix + "/code", params={"file": HIDDEN}).text
    assert len(api.post(prefix + "/search/ast", json=AST).json()["matches"]) == 2
    local = api.get(prefix + "/prs/1").json()
    assert len(local["rule_findings"]) == len(local["test_gaps"]) == 2
    caplog.clear()

    async def check():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            for visible in (True, False):
                if not visible:
                    (root / ".gitignore").write_text("*.py\n")
                expected = [PUBLIC] if visible else []
                for name in (PUBLIC, HIDDEN):
                    http = api.get(prefix + "/code", params={"file": name}, headers=MODEL)
                    read = await client.call_tool("read_code", {"file": name})
                    if name in expected:
                        assert http.json() == payload(read)
                        assert "PUBLIC_OK" in http.json()["text"]
                    else:
                        assert http.status_code == 403 and http.json()["error"]["code"] == "protected_source"
                        assert read.isError and "Nguồn bị loại" in read.content[0].text
                        assert name not in http.text + read.model_dump_json()
                    assert "PRIVATE_MARKER" not in http.text + read.model_dump_json()
                ast = api.post(prefix + "/search/ast", json=AST, headers=MODEL).json()
                pr = api.get(prefix + "/prs/1", headers=MODEL).json()
                hits = await client.call_tool("ast_search", AST)
                detail = await client.call_tool("get_pr_impact", {"pr_number": 1})
                status = await client.call_tool("review_status", {"pr_number": 1})
                wire = json.dumps([ast, pr]) + hits.model_dump_json() + detail.model_dump_json() + status.model_dump_json()
                assert HIDDEN not in wire and "PRIVATE_MARKER" not in wire
                assert ast["matches"] == payload(hits)["matches"]
                assert [m["file"] for m in ast["matches"]] == expected
                assert not ast["truncated"] and not payload(hits)["truncated"]
                assert pr == payload(detail)
                for key in ("rule_findings", "test_gaps"):
                    assert [item["file"] for item in pr[key]] == expected
                assert payload(status)["advisory_count"] == 2 * len(expected)
                if visible:
                    assert "PUBLIC_OK" in ast["matches"][0]["text"]
                    assert any("1 symbol" in r for r in pr["test_selection"]["reasons"])
                else:
                    assert not pr["test_selection"]["reasons"] and PUBLIC not in wire
    anyio.run(check)
    assert HIDDEN not in caplog.text and "PRIVATE_MARKER" not in caplog.text


@pytest.mark.parametrize("tool", ["read_code", "ast_search", "get_pr_impact"])
def test_changed_handle_at_open(project, monkeypatch, tool, caplog):
    root, _, server = project
    opened = []

    def substitute(real_open):
        def guarded(path, *args, **kwargs):
            if path == root.resolve() / PUBLIC:
                opened.append(path)
                path = root / HIDDEN
            return real_open(path, *args, **kwargs)
        return guarded

    monkeypatch.setattr(io, "open", substitute(io.open))
    monkeypatch.setattr(os, "open", substitute(os.open))
    args = {"read_code": {"file": PUBLIC}, "ast_search": AST, "get_pr_impact": {"pr_number": 1}}
    result = call(server, tool, args[tool])
    assert opened
    wire = result.model_dump_json() + caplog.text
    assert HIDDEN not in wire and "PRIVATE_MARKER" not in wire
    if tool == "read_code":
        assert result.isError
    else:
        assert payload(result)["matches" if tool == "ast_search" else "rule_findings"] == []


def test_model_byte_limit_skips_matches(project, monkeypatch):
    _, _, server = project
    monkeypatch.setattr(policy, "MAX_MODEL_SOURCE_BYTES", 16)
    assert call(server, "read_code", {"file": PUBLIC}).isError
    assert not payload(call(server, "ast_search", AST))["matches"]
    assert not payload(call(server, "get_pr_impact", {"pr_number": 1}))["rule_findings"]


def test_pr_error_omits_private_stderr(api, project, monkeypatch, caplog):
    from nexgraph_engine.analysis.prs.gh import GhError

    _, prefix, server = project
    gh_fake.install(monkeypatch, {("pr", "view", "1"): GhError("gh_failed", HIDDEN + " PRIVATE_MARKER")})
    local = api.get(prefix + "/prs/1")
    assert local.status_code == 502 and HIDDEN in local.text
    caplog.clear()
    http = api.get(prefix + "/prs/1", headers=MODEL)
    mcp = call(server, "get_pr_impact", {"pr_number": 1})
    assert http.status_code == 502 and http.json()["error"]["code"] == "gh_failed" and mcp.isError
    wire = http.text + mcp.model_dump_json() + caplog.text
    assert HIDDEN not in wire and "PRIVATE_MARKER" not in wire


def test_pr_rule_cannot_follow_link_to_hidden_yaml(project):
    root, _, server = project
    hidden = root / "withheld.yml"
    hidden.write_text("id: PRIVATE_MARKER\npattern: emit($ARG)\n")
    (root / ".gitignore").write_text("withheld.*\n")
    try:
        (root / ".nexgraph/rules/linked.yml").symlink_to(hidden)
    except OSError:
        pytest.skip("Máy không cho tạo symlink")
    result = call(server, "get_pr_impact", {"pr_number": 1})
    assert "PRIVATE_MARKER" not in result.model_dump_json()
    assert [r["rule_id"] for r in payload(result)["rule_findings"]] == ["audit"]


def test_pr_runner_ignores_hidden_manifest(api, project, monkeypatch):
    root, prefix, server = project
    (root / "package.json").write_text('{"devDependencies":{"vitest":"1"}}')
    (root / ".gitignore").write_text("package.json\n")
    view = json.loads(gh_fake.fixture("pr_list.json"))[0]
    diff = "diff --git a/cart.test.ts b/cart.test.ts\n--- a/cart.test.ts\n+++ b/cart.test.ts\n@@ -1 +1 @@\n-a\n+b\n"
    gh_fake.install(monkeypatch, {("pr", "view", "1"): json.dumps(view), ("pr", "diff", "1"): diff})
    assert api.get(prefix + "/prs/1").json()["test_selection"]["commands"] == ["npx vitest run cart.test.ts"]
    result = payload(call(server, "get_pr_impact", {"pr_number": 1}))
    assert result["test_selection"]["commands"] == ["npm test -- cart.test.ts"]
