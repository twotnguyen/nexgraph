"""Kiểm thử mở rộng CH-19 cho `hook_guard`: `compact`, `GRAPHIFY_HOOK_NUDGE_CAP`, `Glob`, `Grep` và `_with_hint`."""
from __future__ import annotations

import json
import subprocess
import sys

import pytest

from nexgraph_engine.interfaces.hook_guard import guard_output


@pytest.fixture
def proj(api, copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    return root, tmp_path / "appdata", pid


def _payload(tool: str, *, session_id: str = "s-ext", agent_id: str | None = None, **tool_input) -> bytes:
    doc = {"session_id": session_id, "tool_name": tool, "tool_input": tool_input}
    if agent_id is not None:
        doc["agent_id"] = agent_id
    return json.dumps(doc).encode("utf-8")


def test_nudge_cap_and_compact_reset(proj, monkeypatch):
    root, data, _ = proj
    monkeypatch.setenv("GRAPHIFY_HOOK_NUDGE_CAP", "2")
    raw = _payload("Read", session_id="cap-sess", file_path=str(root / "service.py"))

    assert guard_output("read", root, data, False, raw) != ""
    assert guard_output("read", root, data, False, raw) != ""
    # Lần thứ 3 chạm trần GRAPHIFY_HOOK_NUDGE_CAP=2 -> im lặng.
    assert guard_output("read", root, data, False, raw) == ""

    # Subagent cùng session_id nhưng agent_id riêng có ngân sách độc lập.
    sub_raw = _payload("Read", session_id="cap-sess", agent_id="sub-agent-1", file_path=str(root / "service.py"))
    assert guard_output("read", root, data, False, sub_raw) != ""

    # `hook-guard compact` reset toàn bộ bộ đếm nudge của session + subagent và phát lại ngữ cảnh SessionStart.
    compact_in = json.dumps({
        "hook_event_name": "SessionStart",
        "source": "compact",
        "session_id": "cap-sess",
    }).encode("utf-8")
    compact_out = guard_output("compact", root, data, False, compact_in)
    parsed = json.loads(compact_out)["hookSpecificOutput"]
    assert parsed["hookEventName"] == "SessionStart"
    assert "nexgraph_explore" in parsed["additionalContext"]

    # Sau compact -> nudge lại hoạt động bình thường.
    assert guard_output("read", root, data, False, raw) != ""

    # Source khác 'compact' (vd. 'resume') bị bỏ qua im lặng.
    resume_in = json.dumps({"hook_event_name": "SessionStart", "source": "resume", "session_id": "cap-sess"}).encode()
    assert guard_output("compact", root, data, False, resume_in) == ""


def test_compact_also_resets_strict_deny_marker(proj, monkeypatch):
    root, data, _ = proj
    monkeypatch.setenv("GRAPHIFY_HOOK_NUDGE_CAP", "0")
    raw = _payload("Read", session_id="strict-s", file_path=str(root / "service.py"))

    first = json.loads(guard_output("read", root, data, True, raw))["hookSpecificOutput"]
    assert first["permissionDecision"] == "deny"
    second = json.loads(guard_output("read", root, data, True, raw))["hookSpecificOutput"]
    assert "permissionDecision" not in second

    compact_in = json.dumps({"hook_event_name": "SessionStart", "source": "compact", "session_id": "strict-s"}).encode()
    assert guard_output("compact", root, data, False, compact_in) != ""

    after = json.loads(guard_output("read", root, data, True, raw))["hookSpecificOutput"]
    assert after["permissionDecision"] == "deny"


def test_glob_and_grep_matching_with_symbol_hints(proj, monkeypatch):
    root, data, _ = proj
    monkeypatch.setenv("GRAPHIFY_HOOK_NUDGE_CAP", "0")

    # Read gợi ý các symbol có trong service.py qua _with_hint.
    read_out = json.loads(guard_output("read", root, data, False, _payload("Read", file_path=str(root / "service.py"))))
    ctx_read = read_out["hookSpecificOutput"]["additionalContext"]
    assert "Start with:" in ctx_read and "login_user" in ctx_read

    # Grep gợi ý symbol khớp pattern từ SQLite FTS5.
    grep_out = json.loads(guard_output("search", root, data, True, _payload("Grep", pattern="login_user")))
    assert "permissionDecision" not in grep_out["hookSpecificOutput"]
    ctx_grep = grep_out["hookSpecificOutput"]["additionalContext"]
    assert "login_user" in ctx_grep and "What the graph already has:" in ctx_grep

    # Glob khớp cả kind='read' lẫn kind='search' và không bao giờ strict-deny.
    for kind in ("read", "search"):
        glob_out = json.loads(guard_output(kind, root, data, True, _payload("Glob", pattern="*service*.py")))
        assert "permissionDecision" not in glob_out["hookSpecificOutput"]
        assert "nexgraph_explore" in glob_out["hookSpecificOutput"]["additionalContext"]


def test_with_hint_respects_source_policy(proj, monkeypatch):
    root, data, _ = proj
    monkeypatch.setenv("GRAPHIFY_HOOK_NUDGE_CAP", "0")
    (root / ".gitignore").write_text("repo.py\n", encoding="utf-8")
    out = json.loads(guard_output("read", root, data, False, _payload("Read", file_path=str(root / "repo.py"))))
    ctx = out["hookSpecificOutput"]["additionalContext"]
    assert "find_user" not in ctx


def test_cli_hook_guard_compact_subcommand(proj):
    root, data, _ = proj
    compact_in = json.dumps({"hook_event_name": "SessionStart", "source": "compact", "session_id": "cli-s"}).encode()
    res = subprocess.run(
        [sys.executable, "-m", "nexgraph_engine.cli", "hook-guard", "compact",
         "--project", str(root), "--data-dir", str(data)],
        input=compact_in,
        capture_output=True,
    )
    assert res.returncode == 0
    parsed = json.loads(res.stdout.decode("utf-8"))
    assert parsed["hookSpecificOutput"]["hookEventName"] == "SessionStart"
