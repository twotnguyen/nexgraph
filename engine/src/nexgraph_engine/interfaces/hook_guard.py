# Copyright 2026 Safi Shamsi and the Graphify contributors (original hook-guard logic in graphify/cli.py)
# Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph modifications)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
#
# Notice of modification (Apache-2.0 §4(b)):
# This file contains logic adapted from Graphify (`graphify/cli.py:366-385,1131-1290,1557-1815`,
# v0.9.120, Apache-2.0; see `engine/third_party/graphify/NOTICE` and `NOTICE`),
# modified by the NexGraph authors for SQLite-backed freshness checks,
# per-project stamp paths, nudge caps, compact session resets, SQLite symbol hints,
# and NexGraph MCP/CLI hooks.

"""Nhắc trợ lý AI hỏi đồ thị NexGraph trước khi đọc/tìm tệp thô (tương đương ``graphify hook-guard``).

Hook PreToolUse/SessionStart (Claude Code, CodeBuddy) và BeforeTool (Gemini CLI) gọi
``nexgraph-engine hook-guard read|search|gemini|compact --project P --data-dir D [--strict]``.
Luôn fail-open: mọi lỗi đều không in gì, lệnh thoát 0, không bao giờ chặn nhầm một lần gọi tool.
Hỗ trợ:
- ``compact``: reset bộ đếm nudge và cờ strict deny sau khi nén ngữ cảnh (SessionStart compact).
- ``GRAPHIFY_HOOK_NUDGE_CAP`` (mặc định 5; 0 hoặc chuỗi không phải số = tắt trần) theo phiên/subagent.
- Khớp ``Read``, ``Glob``, ``Grep`` và lệnh tìm kiếm ``Bash``.
- Gợi ý ký hiệu từ đồ thị SQLite (``_with_hint``) có tôn trọng ``SourcePolicy``.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
from contextlib import closing
from pathlib import Path

STAMP_TTL = 1800.0
DEFAULT_NUDGE_CAP = 5
_MARKER_GC_AGE = 86400.0
_SAFE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_HINT_TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{1,63}")
_HINT_STOPWORDS = frozenset({
    "rg", "grep", "egrep", "fgrep", "find", "fd", "ack", "ag", "ripgrep",
    "in", "to", "for", "and", "or", "the", "of", "src", "lib", "py", "ts", "js", "dart",
})

_NUDGE = (
    "NexGraph: dự án này có đồ thị tri thức còn mới. Tool MCP `nexgraph_explore`, `query_graph` (câu hỏi tự do) và "
    "`get_context` (đoạn mã liên quan nhất, gọn trong ngân sách token) của server nexgraph chỉ ra "
    "tệp và dòng cần xem, thường tốn ít token hơn đọc hoặc grep tệp thô. Đọc tệp trực tiếp hiệu quả "
    "nhất sau khi đồ thị đã chỉ tới đúng dòng."
)
_DENY = (
    "NexGraph strict: đồ thị tri thức của dự án còn mới và có tệp này. Gọi tool MCP `nexgraph_explore`, `query_graph` "
    "hoặc `get_context` của server nexgraph trước để định hướng, rồi đọc lại tệp: lần đọc sau được phép. "
    "Mỗi phiên chỉ chặn tối đa một lần."
)
_COMPACT_CONTEXT = (
    "NexGraph: ngữ cảnh vừa được nén. Dự án này có đồ thị tri thức SQLite còn mới — dùng tool MCP "
    "`nexgraph_explore` (hoặc `query_graph` / `get_context`) trước khi đọc hoặc grep tệp thô."
)


def stamp_path(data_dir: Path, project_id: str) -> Path:
    return Path(data_dir) / "projects" / project_id / "last_query_stamp"


def touch_query_stamp(data_dir: Path | None, project_id: str | None) -> None:
    """MCP gọi sau ``nexgraph_explore``/``query_graph``/``get_context``. Chỉ ghi tệp trong data_dir."""
    if data_dir is None or not project_id or not _SAFE_ID.fullmatch(project_id):
        return
    try:
        path = stamp_path(data_dir, project_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(str(time.time()), encoding="utf-8")
    except OSError:
        pass


def _git_head(root: Path) -> str | None:
    if not (root / ".git").exists():
        return None
    from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
    try:
        out = run_captured(safe_git_cmd("rev-parse", "HEAD"), cwd=root, env=safe_git_env(), timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    sha = out.stdout.decode("ascii", "replace").strip()
    return sha if out.returncode == 0 and 40 <= len(sha) <= 64 else None


def _indexed_project(root: Path, data_dir: Path | None) -> tuple[str, int, str | None] | None:
    """Trả `(pid, ket_thuc_luc, commit_sha)` khi đồ thị đã xuất bản hợp lệ; None nếu chưa index."""
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import resolve_graph_db

    with closing(open_graph_db(resolve_graph_db(root, data_dir), read_only=True)) as conn:
        store = GraphStore(conn)
        run = store.last_completed_run() if store.has_published_graph() else None
        pid = store.project_id()
    if run is None or not pid or not _SAFE_ID.fullmatch(pid):
        return None
    return pid, int(run[0]), run[1]


def fresh_project(root: Path, data_dir: Path | None, target: Path | None) -> str | None:
    """Id dự án khi graph còn mới với tệp đích; None khi chưa index, graph cũ hoặc vừa hỏi graph.

    Dùng chung cho hook-guard (agent ngoài) và chốt tool tệp của MCP (Nex). Không có `data_dir` thì bỏ
    phần dấu "vừa hỏi graph" (tệp dấu nằm trong data_dir)."""
    info = _indexed_project(root, data_dir)
    if info is None:
        return None
    pid, indexed_at, index_commit = info
    # Kiểm rẻ thay cho freshness() (duyệt và băm cả cây): hook chạy ở mỗi lần gọi tool.
    head = _git_head(root)
    if head and index_commit and head != index_commit:
        return None
    if target is not None and target.is_file() and int(target.stat().st_mtime) > indexed_at:
        return None
    if data_dir is not None:
        try:
            if time.time() - stamp_path(data_dir, pid).stat().st_mtime < STAMP_TTL:
                return None
        except OSError:
            pass
    return pid


_fresh_project = fresh_project


def _hook_strict_enabled(flag: bool) -> bool:
    v = os.environ.get("GRAPHIFY_HOOK_STRICT", "").strip().lower()
    if v in ("1", "true", "yes", "on"):
        return True
    if v in ("0", "false", "no", "off"):
        return False
    return flag


def _session_dir(data_dir: Path, pid: str) -> Path:
    return stamp_path(data_dir, pid).parent / "hook_sessions"


def _gc_session_markers(directory: Path) -> None:
    try:
        cutoff = time.time() - _MARKER_GC_AGE
        for entry in os.scandir(directory):
            try:
                if entry.stat().st_mtime < cutoff:
                    os.unlink(entry.path)
            except OSError:
                pass
    except OSError:
        pass


def _nudge_key(payload: dict) -> str:
    sid = re.sub(r"[^A-Za-z0-9_-]", "_", str(payload.get("session_id") or ""))[:64]
    if not sid:
        return ""
    agent = str(payload.get("agent_id") or "")
    if agent:
        sid += "-" + hashlib.sha256(agent.encode("utf-8")).hexdigest()[:16]
    return sid


def _nudge_allowed(data_dir: Path, pid: str, payload: dict) -> bool:
    """Giới hạn số lần nhắc theo phiên/subagent bằng `GRAPHIFY_HOOK_NUDGE_CAP` (mặc định 5; 0 = tắt trần)."""
    try:
        cap = int(os.environ.get("GRAPHIFY_HOOK_NUDGE_CAP", str(DEFAULT_NUDGE_CAP)))
    except ValueError:
        cap = 0
    key = _nudge_key(payload)
    if not key or cap <= 0:
        return True
    try:
        directory = _session_dir(data_dir, pid)
        directory.mkdir(parents=True, exist_ok=True)
        marker = directory / f"{key}.nudges"
        try:
            count = int(marker.read_text(encoding="utf-8").strip() or "0")
        except (OSError, ValueError):
            count = 0
        if count >= cap:
            return False
        marker.write_text(str(count + 1), encoding="utf-8")
        if count == 0:
            _gc_session_markers(directory)
        return True
    except OSError:
        return True


def reset_hook_session(data_dir: Path, pid: str, session_id: str) -> int:
    """Xoá bộ đếm nudge (kể cả subagent) và cờ strict deny của phiên sau khi nén ngữ cảnh (`compact`)."""
    sid = re.sub(r"[^A-Za-z0-9_-]", "_", str(session_id or ""))[:64]
    if not sid:
        return 0
    directory = _session_dir(data_dir, pid)
    if not directory.is_dir():
        return 0
    own = re.compile(re.escape(sid) + r"(?:-[0-9a-f]{16})?\.nudges|" + re.escape(sid) + r"\.denied")
    removed = 0
    for entry in os.scandir(directory):
        if own.fullmatch(entry.name):
            try:
                os.unlink(entry.path)
                removed += 1
            except OSError:
                pass
    return removed


def _claim_deny(data_dir: Path, pid: str, session_id: str) -> bool:
    sid = re.sub(r"[^A-Za-z0-9_-]", "_", session_id)[:64]
    if not sid:
        return False
    marker = _session_dir(data_dir, pid) / f"{sid}.denied"
    try:
        marker.parent.mkdir(parents=True, exist_ok=True)
        os.close(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
        _gc_session_markers(marker.parent)
        return True
    except OSError:
        return False


def _pre_tool(payload: dict, *, event: str = "PreToolUse") -> str:
    return json.dumps({"hookSpecificOutput": {"hookEventName": event, **payload}},
                      ensure_ascii=False, separators=(",", ":")) + "\n"


def _hint_text(raw: str, limit: int) -> str:
    cleaned = re.sub(r"[\r\n\t]+", " ", str(raw or "")).strip()
    return cleaned[:limit]


def _search_hint_terms(tool_input: dict) -> list[str]:
    raw = str(tool_input.get("pattern") or tool_input.get("command") or "")
    out: list[str] = []
    seen: set[str] = set()
    for match in _HINT_TOKEN_RE.finditer(raw):
        tok = match.group(0)
        low = tok.lower()
        if low in _HINT_STOPWORDS or low in seen:
            continue
        seen.add(low)
        out.append(tok)
        if len(out) >= 5:
            break
    return out


def _graph_hint(
    root: Path,
    data_dir: Path | None,
    *,
    terms: list[str] | None = None,
    rel_file: str | None = None,
) -> tuple[str | None, list[str]]:
    """Tra nhanh SQLite để lấy tối đa 5 ký hiệu gợi ý cho lời nhắc (tôn trọng `SourcePolicy`)."""
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import resolve_graph_db
    from nexgraph_engine.storage.store.search import search

    with closing(open_graph_db(resolve_graph_db(root, data_dir), read_only=True)) as conn:
        store = GraphStore(conn)
        if not store.has_published_graph():
            return None, []
        policy = SourcePolicy(root, store.last_exclude())
        lines: list[str] = []
        command: str | None = None
        if rel_file:
            rel = rel_file.replace("\\", "/")
            if not policy.allows(rel):
                return None, []
            rows = conn.execute(
                "SELECT n.nhan, n.dong_bat_dau FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut <> 'file'"
                " ORDER BY n.dong_bat_dau, n.ma_nut LIMIT 5",
                (rel,),
            ).fetchall()
            if rows:
                first_line = rows[0]["dong_bat_dau"] or 1
                command = f'nexgraph_explore(query="{_hint_text(rel, 120)}:{first_line}")'
                for r in rows:
                    loc = f" L{r['dong_bat_dau']}" if r["dong_bat_dau"] else ""
                    lines.append(f"- {_hint_text(r['nhan'], 80)} ({_hint_text(rel, 120)}{loc})")
            return command, lines
        if terms:
            query_str = " ".join(terms[:5])
            hits = [n for n, _ in search(conn, query_str, limit=5, any_terms=True)
                    if n.file is None or policy.allows(n.file)]
            if hits:
                command = f'nexgraph_explore(query="{_hint_text(query_str, 80)}")'
                for n in hits:
                    src = _hint_text(n.file or "?", 120)
                    loc = f" L{n.line_start}" if n.line_start else ""
                    lines.append(f"- {_hint_text(n.label, 80)} ({src}{loc})")
            return command, lines
    return None, []


def _with_hint(
    nudge_json: str,
    root: Path,
    data_dir: Path | None,
    *,
    terms: list[str] | None = None,
    rel_file: str | None = None,
) -> str:
    """Nối gợi ý lệnh MCP và các ký hiệu sẵn có trong đồ thị vào JSON hook (fail-open)."""
    if not terms and not rel_file:
        return nudge_json
    try:
        command, lines = _graph_hint(root, data_dir, terms=terms, rel_file=rel_file)
        if not command and not lines:
            return nudge_json
        parsed = json.loads(nudge_json)
        out = parsed["hookSpecificOutput"]
        key = "permissionDecisionReason" if "permissionDecisionReason" in out else "additionalContext"
        extra = f"\nStart with: `{command}`" if command else ""
        if lines:
            extra += "\nWhat the graph already has:\n" + "\n".join(lines)
        out[key] += extra
        return json.dumps(parsed, ensure_ascii=False, separators=(",", ":")) + "\n"
    except Exception:
        return nudge_json


def _handle_compact(project: Path, data_dir: Path | None, raw: bytes) -> str:
    try:
        d = json.loads(raw.decode("utf-8"))
    except Exception:
        return ""
    if data_dir is None or not isinstance(d, dict):
        return ""
    if d.get("hook_event_name", "SessionStart") != "SessionStart" or d.get("source") != "compact":
        return ""
    root = Path(project).resolve()
    info = _indexed_project(root, data_dir)
    if info is None:
        return ""
    pid, _, index_commit = info
    reset_hook_session(data_dir, pid, str(d.get("session_id") or ""))
    head = _git_head(root)
    if head and index_commit and head != index_commit:
        return ""
    return _pre_tool({"additionalContext": _COMPACT_CONTEXT}, event="SessionStart")


def _rel_inside_project(value: str, root: Path) -> str | None:
    try:
        p = Path(value)
        resolved = (p if p.is_absolute() else root / p).resolve()
        if not resolved.is_relative_to(root) or resolved.is_relative_to(root / ".nexgraph"):
            return None
        return resolved.relative_to(root).as_posix()
    except (OSError, RuntimeError, ValueError):
        return None


def _parse_tool_request(
    kind: str,
    root: Path,
    d: dict,
) -> tuple[bool, Path | None, str | None, list[str] | None]:
    """Kiểm tra yêu cầu PreToolUse hợp lệ và trích `(ok, target, rel_file, hint_terms)`."""
    t = d.get("tool_input", d)
    if not isinstance(t, dict):
        return False, None, None, None
    tool = d.get("tool_name")
    rel_file: str | None = None
    for value in (t.get("file_path"), t.get("path")):
        if value:
            rel = _rel_inside_project(str(value), root)
            if rel is None:
                return False, None, None, None
            if value == t.get("file_path"):
                rel_file = rel

    if kind == "search":
        command = str(t.get("command") or "")
        if command:
            from nexgraph_engine.adapters.graphify.runner import _bash_invokes_search
            if not _bash_invokes_search(command):
                return False, None, None, None
            return True, None, rel_file, _search_hint_terms(t)
        if tool in (None, "Grep", "Glob") and t.get("pattern"):
            return True, None, rel_file, _search_hint_terms(t)
        return False, None, None, None

    if kind == "read":
        fp = str(t.get("file_path") or "")
        if fp:
            target = Path(fp) if Path(fp).is_absolute() else root / fp
            return True, target, rel_file or _rel_inside_project(fp, root), None
        if tool == "Glob":
            return bool(t.get("pattern")), None, None, _search_hint_terms(t)
        return True, None, None, None

    return False, None, None, None


def guard_output(kind: str, project: Path, data_dir: Path | None, strict: bool, raw: bytes) -> str:
    """Nội dung in ra stdout cho hook; chuỗi rỗng nghĩa là im lặng."""
    if kind == "gemini":  # BeforeTool của Gemini phải luôn có quyết định allow
        out: dict = {"decision": "allow"}
        try:
            if data_dir is not None and _fresh_project(Path(project).resolve(), data_dir, None):
                out["additionalContext"] = _NUDGE
        except Exception:
            pass
        return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    if kind == "compact":
        try:
            return _handle_compact(project, data_dir, raw)
        except Exception:
            return ""
    try:
        d = json.loads(raw.decode("utf-8"))
        if data_dir is None or not isinstance(d, dict):
            return ""
        root = Path(project).resolve()
        ok, target, rel_file, hint_terms = _parse_tool_request(kind, root, d)
        if not ok:
            return ""
        pid = _fresh_project(root, data_dir, target)
        if pid is None:
            return ""
        tool = d.get("tool_name")
        if _hook_strict_enabled(strict) and kind == "read" and tool in (None, "Read") and target is not None \
                and _claim_deny(data_dir, pid, str(d.get("session_id") or "")):
            deny_json = _pre_tool({"permissionDecision": "deny", "permissionDecisionReason": _DENY})
            return _with_hint(deny_json, root, data_dir, rel_file=rel_file)
        if not _nudge_allowed(data_dir, pid, d):
            return ""
        nudge_json = _pre_tool({"additionalContext": _NUDGE})
        return _with_hint(nudge_json, root, data_dir, terms=hint_terms, rel_file=rel_file)
    except Exception:
        return ""

