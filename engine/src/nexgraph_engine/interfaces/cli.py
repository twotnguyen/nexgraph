from __future__ import annotations

import argparse
import json
import logging
import multiprocessing
import os
import socket
import sys
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import uvicorn

# uvicorn và api.app nạp trong _serve: hook-guard chạy ở mỗi lần gọi tool của agent, không được trả 0,3 s nạp FastAPI.

MIN_TOKEN_LEN = 32
logger = logging.getLogger("nexgraph_engine.interfaces.cli")  # `python -m` đặt __name__ = "__main__"; cần đúng tên để handler của package bắt


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="nexgraph-engine")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve", help="Chạy HTTP API nội bộ tại 127.0.0.1")
    serve.add_argument("--data-dir", required=True, type=Path)
    serve.add_argument("--port", type=int, default=0)
    serve.add_argument(
        "--exit-on-stdin-close",
        action="store_true",
        help="Tự thoát khi stdin đóng (tiến trình cha chết), để không để lại engine mồ côi",
    )
    mcp = sub.add_parser("mcp", help="Chạy MCP server chỉ đọc qua stdio cho trợ lý AI")
    mcp.add_argument("--project", required=True, type=Path)
    mcp.add_argument("--data-dir", type=Path, default=None,
                     help="Thư mục dữ liệu của app, cần khi đồ thị không lưu trong <project>/.nexgraph")
    mcp.add_argument("--http", action="store_true",
                     help="Streamable HTTP tại 127.0.0.1 thay vì stdio; cần NEXGRAPH_MCP_KEY (>=32 ký tự)")
    mcp.add_argument("--port", type=int, default=0)
    mcp.add_argument("--file-guard", choices=("off", "nudge", "strict"), default="off",
                     help="Tool read_file/grep/glob: nhắc (nudge) hoặc chặn một lần (strict) khi agent chưa tra đồ thị")
    mcp.add_argument("--global", dest="global_graph", action="store_true",
                     help="Graph chung nhiều repo: thêm list_repositories, query_graph nhận repository (cần --data-dir)")
    tool_mode = mcp.add_mutually_exclusive_group()
    tool_mode.add_argument("--compact-tools", dest="compact_tools", action="store_true",
                           help="Chế độ gọn nhẹ: chỉ đăng ký mega-tool nexgraph_explore + resources")
    tool_mode.add_argument("--all-tools", dest="compact_tools", action="store_false",
                           help="Đăng ký đầy đủ toàn bộ bộ tool MCP (mặc định)")
    mcp.set_defaults(compact_tools=False)
    refresh = sub.add_parser("refresh", help="Cập nhật tăng dần đồ thị của một dự án đã lập chỉ mục (dùng cho git hook)")
    refresh.add_argument("--project", required=True, type=Path)
    refresh.add_argument("--data-dir", type=Path, default=None)
    refresh.add_argument("--hook", choices=GIT_HOOKS, default=None, help="Tên git hook đang gọi; quyết định luật bỏ qua")
    refresh.add_argument("hook_args", nargs="*", help=argparse.SUPPRESS)
    imp = sub.add_parser("import-graph",
                         help="Nạp đồ thị đã xuất trong <project>/.nexgraph vào graph.db")
    imp.add_argument("--project", required=True, type=Path)
    imp.add_argument("--graph-json", type=Path, default=None,
                     help="Đường dẫn graph.json; mặc định <project>/.nexgraph/graph.json")
    pipe = sub.add_parser("pipeline-run", help="Chạy một bước pipeline phân tích trong tiến trình con (nội bộ)")
    pipe.add_argument("--root", required=True, type=Path, help="Gốc dự án cần phân tích")
    pipe.add_argument("--out", type=Path, default=None, help="Thư mục đầu ra; mặc định <root>/.nexgraph")
    pipe.add_argument("vendor_args", nargs=argparse.REMAINDER,
                      help="Lệnh và tham số cho pipeline (ví dụ: extract . --code-only)")
    guard = sub.add_parser("hook-guard", help="Hook PreToolUse/BeforeTool/SessionStart: nhắc trợ lý AI hỏi graph trước khi đọc tệp (luôn thoát 0)")
    guard.add_argument("kind", choices=["read", "search", "gemini", "compact"])
    guard.add_argument("--project", required=True, type=Path)
    guard.add_argument("--data-dir", type=Path, default=None)
    guard.add_argument("--strict", action="store_true", help="Chặn lần Read đầu tiên mỗi phiên khi chưa hỏi graph")
    return parser


GIT_HOOKS = ("post-commit", "post-checkout", "post-merge", "post-rewrite")
_SKIPPED = {"status": "skipped", "added": 0, "changed": 0, "removed": 0, "seconds": 0.0}


def _git_out(project: Path, *args: str) -> str | None:
    import subprocess
    from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
    try:
        r = run_captured(safe_git_cmd(*args, cwd_flag=project), cwd=project, env=safe_git_env(), timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.decode("utf-8", "replace").strip() if r.returncode == 0 else None


def _git_dir(project: Path) -> Path | None:
    """Thư mục git riêng của worktree (chứa rebase-merge, MERGE_HEAD…); worktree có `.git` là tệp nên phải hỏi git."""
    if (project / ".git").is_dir():
        return project / ".git"
    raw = _git_out(project, "rev-parse", "--git-path", ".")
    return (project / raw).resolve() if raw else None


_GIT_MARKERS = ("rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD")


def _git_state(project: Path) -> tuple[set[str], list[str], str | None]:
    """(dấu trạng thái có mặt, tối đa 2 dòng đầu `sequencer/todo`, tiêu đề HEAD).

    Khối hook chụp sẵn các giá trị này đồng bộ trước khi chạy nền (biến NEXGRAPH_GIT_STATE…), vì lúc Python
    khởi động xong thì git đã đi tiếp; chạy tay thì đọc đĩa."""
    env = os.environ
    if "NEXGRAPH_GIT_STATE" in env:
        todo = [s for s in env.get("NEXGRAPH_SEQ_TODO", "").splitlines() if s.strip()][:2]
        return set(env["NEXGRAPH_GIT_STATE"].split()), todo, env.get("NEXGRAPH_HEAD_SUBJECT")
    git_dir = _git_dir(project)
    if git_dir is None:
        return set(), [], None
    try:
        todo = [s for s in (git_dir / "sequencer" / "todo").read_text(encoding="utf-8").splitlines() if s.strip()][:2]
    except OSError:
        todo = []
    subject = _git_out(project, "log", "-1", "--format=%s") if len(todo) > 1 else None
    return {m for m in _GIT_MARKERS if (git_dir / m).exists()}, todo, subject


def _mid_pick_sequence(todo: list[str], head_subject: str | None) -> bool:
    """Cherry-pick/revert một dải: bỏ qua mọi bước trừ bước cuối. `sequencer/` cũ (sau reset --hard) không được tính."""
    if len(todo) < 2:
        return False
    verb, _, rest = todo[0].partition(" ")
    subject = rest.partition(" ")[2]
    expected = {"pick": subject, "revert": f'Revert "{subject}"'}.get(verb)
    return expected is not None and head_subject == expected


def _skip_reason(project: Path, hook: str | None, args: list[str]) -> str | None:
    """Luật bỏ qua giống graphify hooks.py. git còn giữ MERGE_HEAD khi post-merge chạy và rebase-merge/ khi post-rewrite chạy."""
    if os.environ.get("NEXGRAPH_SKIP_HOOK") == "1":
        return "skip_env"
    if hook == "post-checkout" and (len(args) < 3 or args[2] != "1" or args[0] == args[1]):
        return "no_branch_switch"
    if hook == "post-rewrite" and args[:1] != ["rebase"]:
        return "amend"  # amend đã được post-commit cập nhật
    state, todo, head_subject = _git_state(project)
    if hook != "post-rewrite" and state & {"rebase-merge", "rebase-apply"}:
        return "rebase"
    if hook != "post-merge" and "MERGE_HEAD" in state:
        return "merge"
    if hook == "post-commit":  # git còn giữ CHERRY_PICK_HEAD khi post-commit chạy
        return "cherry_pick" if _mid_pick_sequence(todo, head_subject) else None
    if "CHERRY_PICK_HEAD" in state:
        return "cherry_pick"
    return None


def _import_graph_cmd(project: Path, graph_json: Path | None) -> int:
    """Nạp graph.json vào `<project>/.nexgraph/graph.db`; in một dòng JSON cho script/CI.

    Job lập chỉ mục dùng cùng bộ nạp này qua `pipeline.job` (N2-E2); lệnh này giữ cho script/CI
    nạp lại một đồ thị đã xuất mà không chạy lại pipeline.
    """
    from nexgraph_engine.indexing.graphify_import import import_graph_json
    from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path, open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = project.expanduser().resolve()
    if not root.is_dir():
        print(f"Không phải thư mục dự án: {root}", file=sys.stderr)
        return 2
    source = graph_json.expanduser() if graph_json is not None else ensure_safe_nexgraph_path(root, "graph.json")
    if not source.is_file():
        print(f"Không thấy graph.json: {source}", file=sys.stderr)
        return 3
    conn = open_graph_db(ensure_safe_nexgraph_path(root, "graph.db"))
    try:
        report = import_graph_json(GraphStore(conn), root, source)
    finally:
        conn.close()
    print(json.dumps({
        "status": "ok", "graph_json": report.graph_json, "files": report.files, "nodes": report.nodes,
        "edges": report.edges, "communities": report.communities, "tested_by": report.tested_by,
        "enriched_nodes": report.enriched_nodes, "estimated_nodes": report.estimated_nodes,
        "missing_files": list(report.missing_files), "rejected_paths": list(report.rejected_paths),
        "seconds": report.seconds,
    }, ensure_ascii=False))
    return 0


def _refresh_logger(data_dir: Path | None, hook: str | None):
    def log(payload: dict) -> None:
        if data_dir is None:
            return
        from datetime import datetime
        try:
            (data_dir / "logs").mkdir(parents=True, exist_ok=True)
            with (data_dir / "logs" / "refresh.log").open("a", encoding="utf-8") as f:
                f.write(f"{datetime.now().isoformat(timespec='seconds')} {hook or 'manual'} {json.dumps(payload, ensure_ascii=False)}\n")
        except OSError:
            pass
    return log


def _refresh_cmd(project: Path, data_dir: Path | None, hook: str | None = None, hook_args: list[str] | None = None) -> int:
    """Bọc `_refresh`: bỏ qua theo trạng thái git, ghi `<data_dir>/logs/refresh.log`, timeout NEXGRAPH_REFRESH_TIMEOUT (600 s)."""
    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"):
        os.environ.pop(key, None)  # hook có thể chạy từ kho/worktree khác với dự án
    log = _refresh_logger(data_dir, hook)
    reason = _skip_reason(project, hook, hook_args or [])
    if reason:
        out = {**_SKIPPED, "reason": reason}
        print(json.dumps(out))
        log(out)
        return 0
    try:
        timeout = float(os.environ.get("NEXGRAPH_REFRESH_TIMEOUT") or 600)
    except ValueError:
        timeout = 600.0

    def bail() -> None:
        log({"status": "timeout", "seconds": timeout})
        os._exit(124)  # SQLite và khoá flock tự phục hồi khi tiến trình chết

    timer = threading.Timer(timeout, bail) if timeout > 0 else None
    if timer:
        timer.daemon = True
        timer.start()
    # Từ hook: khoá ghi bận thì chờ (tối đa nửa timeout) chứ không bỏ qua, nếu không thay đổi của lần checkout/merge này bị mất.
    deadline = time.monotonic() + (timeout / 2 if hook and timeout > 0 else 300 if hook else 0)
    try:
        while True:
            code, out = _refresh(project, data_dir)
            if out.get("reason") != "index_running" or time.monotonic() >= deadline:
                break
            time.sleep(1)
    except Exception as exc:
        log({"status": "error", "error": repr(exc)})
        raise
    finally:
        if timer:
            timer.cancel()
    if code == 0:
        print(json.dumps(out))
    log(out)
    return code


def _refresh(project: Path, data_dir: Path | None) -> tuple[int, dict]:
    """(0, kết quả) kể cả khi bỏ qua (không bao giờ làm lệnh git thất bại); (3, …) khi dự án chưa lập chỉ mục."""
    import sqlite3

    from nexgraph_engine.pipeline.legacy_refresh import refresh_project
    from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db
    from nexgraph_engine.indexing.sources import sources_root
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.publication import GraphWriteBusy, graph_writer, is_busy_error

    skipped = {**_SKIPPED, "reason": "index_running"}
    try:
        db = resolve_graph_db(project, data_dir)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3, {"status": "not_indexed"}
    try:
        # Ghi thẳng vào CSDL thật trong MỘT giao dịch (REV-10): kill giữa chừng giữ nguyên đồ thị cũ,
        # không phải chép cả CSDL hai lần. Chỉ khoá ghi bận mới bỏ qua; lỗi thật (đầy đĩa…) phải lộ ra.
        with graph_writer(db) as live_path, closing(open_graph_db(live_path)) as conn:
            store = GraphStore(conn)
            if not store.has_published_graph():
                print(f"Dự án chưa được lập chỉ mục trong NexGraph: {project}", file=sys.stderr)
                return 3, {"status": "not_indexed"}
            # Lần refresh trước bị kill để lại dòng 'cho' (dữ liệu đã rollback khi mở CSDL).
            store.abort_stale_runs()
            pid = store.project_id()
            from nexgraph_engine.pipeline.refresh import refresh_action, refresh_pipeline

            root_resolved = project.resolve()
            in_project_db = (root_resolved / ".nexgraph" / "graph.db").resolve()
            storage_dir = live_path.parent if live_path != in_project_db else None
            action = refresh_action(store, root_resolved, out_dir=storage_dir)
            if action == "pipeline_mismatch":
                return 0, {**_SKIPPED, "reason": "pipeline_mismatch"}
            if action == "graphify":
                # Đồ thị dựng bằng pipeline vendor: `update` tăng dần + replace_files theo manifest.
                r = refresh_pipeline(store, root_resolved, out_dir=storage_dir)
            else:
                r = refresh_project(store, root_resolved, sources_dir=sources_root(data_dir, pid), keep_sources=data_dir is None,
                                    transcript_dir=data_dir / "transcripts" / pid if data_dir and pid else None)
    except GraphWriteBusy:
        return 0, skipped
    except sqlite3.OperationalError as exc:
        if is_busy_error(exc):
            return 0, skipped
        raise
    out = {"status": "ok", "added": r.added, "changed": r.changed, "removed": r.removed,
           "unchanged": r.unchanged, "seconds": round(r.seconds, 3), "pipeline": r.pipeline}
    return 0, out


def _exit_when_stdin_closes(server: uvicorn.Server) -> None:
    """Chặn đến khi stdin gặp EOF (tiến trình cha thoát hoặc bị kill), rồi tắt server."""
    try:
        sys.stdin.buffer.read()
    finally:
        server.should_exit = True


def _serve(data_dir: Path, port: int, exit_on_stdin_close: bool) -> int:
    import uvicorn

    from nexgraph_engine.interfaces.api.app import create_app
    from nexgraph_engine.indexing.index.extract_cache import sweep_orphan_caches

    token = os.environ.get("NEXGRAPH_TOKEN", "")
    if len(token) < MIN_TOKEN_LEN:
        print("NEXGRAPH_TOKEN is required (>=32 chars)", file=sys.stderr)
        return 2
    data_dir.mkdir(parents=True, exist_ok=True)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", port))
    sock.listen(128)  # nhận kết nối vào hàng đợi ngay cả trước khi uvicorn accept
    real_port = sock.getsockname()[1]
    app = create_app(token, {f"127.0.0.1:{real_port}", f"localhost:{real_port}"}, data_dir=data_dir)

    print(json.dumps({"event": "ready", "port": real_port, "pid": os.getpid()}), flush=True)
    logger.info("HTTP API tại 127.0.0.1:%s (pid %s), dữ liệu %s", real_port, os.getpid(), data_dir)

    class _GracefulServer(uvicorn.Server):
        async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
            # Đóng mọi subscriber SSE trước khi uvicorn chờ request xong, tránh treo 15 s khi tắt (ENG-09).
            app.state.services.bus.close()
            await super().shutdown(sockets=sockets)

    server = _GracefulServer(uvicorn.Config(app, log_level="warning", timeout_graceful_shutdown=2))
    app.state.on_shutdown = lambda: setattr(server, "should_exit", True)
    # Dọn cache trích xuất của engine trước bị dừng cứng (ENG-extract-killed); nền, không làm chậm lúc sẵn sàng.
    threading.Thread(target=sweep_orphan_caches, name="don-cache-trich-xuat", daemon=True).start()
    if exit_on_stdin_close:
        threading.Thread(target=_exit_when_stdin_closes, args=(server,), daemon=True).start()
    server.run(sockets=[sock])
    return 0


def main(argv: list[str] | None = None) -> int:
    multiprocessing.freeze_support()
    argv = sys.argv[1:] if argv is None else argv
    try:
        args = _build_parser().parse_args(argv)
    except SystemExit:
        # Hook thoát 2 thì Claude Code chặn lần gọi tool: tham số sai của hook-guard vẫn phải thoát 0.
        if argv[:1] == ["hook-guard"]:
            return 0
        raise
    if args.command in ("serve", "mcp"):
        from nexgraph_engine.core.logging_setup import configure_logging
        configure_logging()  # stderr; stdout của `mcp` là giao thức
    if args.command == "serve":
        return _serve(args.data_dir, args.port, args.exit_on_stdin_close)
    if args.command == "refresh":
        return _refresh_cmd(args.project, args.data_dir, args.hook, args.hook_args)
    if args.command == "import-graph":
        return _import_graph_cmd(args.project, args.graph_json)
    if args.command == "pipeline-run":
        from nexgraph_engine.pipeline.child import run_vendor

        out = args.out if args.out is not None else args.root / ".nexgraph"
        return run_vendor(args.root, out, list(args.vendor_args))
    if args.command == "mcp":
        from nexgraph_engine.interfaces.mcp.server import ProjectNotIndexed, run_http, run_stdio
        logger.info("MCP %s: dự án %s", "HTTP" if args.http else "stdio", args.project)
        if args.http:
            key = os.environ.get("NEXGRAPH_MCP_KEY", "")
            if len(key) < MIN_TOKEN_LEN:
                print("NEXGRAPH_MCP_KEY is required (>=32 chars)", file=sys.stderr)
                return 2
        try:
            if args.http:
                return run_http(args.project, args.data_dir, args.port, key, args.global_graph,
                                compact_tools=args.compact_tools)
            return run_stdio(args.project, args.data_dir, args.global_graph, args.file_guard,
                             compact_tools=args.compact_tools)
        except ProjectNotIndexed as exc:
            print(str(exc), file=sys.stderr)  # stdout dành riêng cho giao thức MCP
            return 3
    if args.command == "hook-guard":
        from nexgraph_engine.interfaces.hook_guard import guard_output
        try:
            raw = b"" if args.kind == "gemini" else sys.stdin.buffer.read()
            sys.stdout.buffer.write(guard_output(args.kind, args.project, args.data_dir, args.strict, raw).encode("utf-8"))
        except Exception as exc:
            logger.warning("hook-guard bỏ qua do lỗi: %s", type(exc).__name__)  # fail-open: không chặn lần gọi tool
        return 0
    return 2


# ── Thin CLI `nexgraph` (1C — 8 lệnh chuẩn hỗ trợ --json) ────────────────────


def _add_json_flag(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", dest="as_json", action="store_true", default=argparse.SUPPRESS,
                        help="Xuất kết quả dạng JSON một đối tượng")


def _build_thin_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="nexgraph", description="NexGraph CLI mỏng (~8 lệnh chuẩn trên lõi SQLite)")
    parser.add_argument("--json", dest="as_json", action="store_true", default=False,
                        help="Xuất kết quả dạng JSON")
    sub = parser.add_subparsers(dest="command", required=True)

    idx = sub.add_parser("index", help="Lập chỉ mục dự án vào đồ thị SQLite")
    idx.add_argument("project", nargs="?", type=Path, default=Path("."))
    idx.add_argument("--data-dir", type=Path, default=None)
    idx.add_argument("--subdir", type=str, default=None)
    idx.add_argument("--force", action="store_true")
    idx.add_argument("--workers", type=int, default=None)
    idx.add_argument("--include-docs", action="store_true")
    idx.add_argument("--include-config", action="store_true")
    idx.add_argument("--include-images", action="store_true")
    idx.add_argument("--include-media", action="store_true")
    _add_json_flag(idx)

    ref = sub.add_parser("refresh", help="Cập nhật tăng dần đồ thị của dự án")
    ref.add_argument("project", nargs="?", type=Path, default=Path("."))
    ref.add_argument("--data-dir", type=Path, default=None)
    _add_json_flag(ref)

    qry = sub.add_parser("query", help="Truy vấn đồ thị (explore RRF+RWR hoặc ask BFS/DFS)")
    qry.add_argument("question", type=str)
    qry.add_argument("--project", type=Path, default=Path("."))
    qry.add_argument("--data-dir", type=Path, default=None)
    qry.add_argument("--mode", choices=("explore", "bfs", "dfs"), default="explore")
    qry.add_argument("--depth", type=int, default=2)
    qry.add_argument("--budget", type=int, default=4000)
    qry.add_argument("--session-id", type=str, default=None)
    qry.add_argument("--blast-radius", action="store_true")
    _add_json_flag(qry)

    imp = sub.add_parser("impact", help="Phân tích vùng ảnh hưởng ngược của nút/tệp hoặc Git diff hiện tại")
    imp.add_argument("target", nargs="?", type=str, default=None,
                     help="Id nút/nhãn/đường dẫn tệp; bỏ trống để phân tích thay đổi Git chưa commit")
    imp.add_argument("--project", type=Path, default=Path("."))
    imp.add_argument("--data-dir", type=Path, default=None)
    imp.add_argument("--relation", type=str, default="", help="Lọc loại quan hệ, vd. calls,imports")
    imp.add_argument("--depth", type=int, default=2)
    imp.add_argument("--exclude-hubs", action="store_true")
    _add_json_flag(imp)

    exp = sub.add_parser("export", help="Xuất đồ thị ra tệp (json, markdown, html, graphml, cypher, svg, wiki, obsidian, callflow_html...)")
    exp.add_argument("format", type=str)
    exp.add_argument("--project", type=Path, default=Path("."))
    exp.add_argument("--data-dir", type=Path, default=None)
    exp.add_argument("--output", "-o", type=Path, default=None, help="Thư mục đầu ra; mặc định <project>/.nexgraph/exports")
    exp.add_argument("--scope", choices=("all", "community", "node"), default="all")
    exp.add_argument("--scope-value", type=str, default=None)
    exp.add_argument("--lang", choices=("vi", "en"), default="vi")
    _add_json_flag(exp)

    diag = sub.add_parser("diagnose", help="Chẩn đoán nhanh đồ thị SQLite (đa cạnh song song, tin cậy, chu trình, độ mới)")
    diag.add_argument("project", nargs="?", type=Path, default=Path("."))
    diag.add_argument("--data-dir", type=Path, default=None)
    _add_json_flag(diag)

    mcp = sub.add_parser("mcp", help="Chạy MCP server chỉ đọc (stdio hoặc Streamable HTTP)")
    mcp.add_argument("--project", type=Path, default=Path("."))
    mcp.add_argument("--data-dir", type=Path, default=None)
    mcp.add_argument("--http", action="store_true")
    mcp.add_argument("--port", type=int, default=0)
    mcp.add_argument("--file-guard", choices=("off", "nudge", "strict"), default="off")
    mcp.add_argument("--global", dest="global_graph", action="store_true")
    tool_mode = mcp.add_mutually_exclusive_group()
    tool_mode.add_argument("--compact-tools", dest="compact_tools", action="store_true")
    tool_mode.add_argument("--all-tools", dest="compact_tools", action="store_false")
    mcp.set_defaults(compact_tools=False)
    _add_json_flag(mcp)

    mrg = sub.add_parser("merge-driver", help="Trộn 3 chiều tệp đồ thị JSON (chống nút ma #2418, nền cho Git merge driver)")
    mrg.add_argument("base", type=Path, help="Bản gốc chung (%O)")
    mrg.add_argument("ours", type=Path, help="Bản hiện tại (%A, ghi đè nếu không đặt --output)")
    mrg.add_argument("theirs", type=Path, help="Bản nhánh kia (%B)")
    mrg.add_argument("--output", "-o", type=Path, default=None, help="Tệp đích; mặc định ghi đè `ours` theo chuẩn Git")
    _add_json_flag(mrg)
    return parser


def _emit(payload: dict, text: str, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(text)


def _thin_index(args: argparse.Namespace) -> int:
    from nexgraph_engine.core.schema.db import ensure_safe_nexgraph_path, open_graph_db
    from nexgraph_engine.indexing.index.pipeline_state import LEGACY, write_build_markers
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = args.project.expanduser().resolve()
    if not root.is_dir():
        print(f"Không phải thư mục dự án: {root}", file=sys.stderr)
        return 2
    if args.data_dir is not None:
        from nexgraph_engine.storage.store.projects import ProjectRegistry
        info = ProjectRegistry(args.data_dir).open_project(root)
        db_path = info.graph_db
        out_dir: Path | None = db_path.parent
    else:
        db_path = ensure_safe_nexgraph_path(root, "graph.db")
        out_dir = None

    with closing(open_graph_db(db_path)) as conn:
        store = GraphStore(conn)
        store.init_project(root.name, (root / ".git").exists())
        indexer = Indexer(
            store,
            root,
            on_progress=lambda _ev: None,
            cancel=threading.Event(),
            subdir=args.subdir,
            include_docs=args.include_docs,
            include_media=args.include_media,
            include_config=args.include_config,
            include_images=args.include_images,
            workers=args.workers,
            force=args.force,
        )
        res = indexer.run()
        files_count = store.stats()["files"]
    if res.state == "hoan_tat":
        write_build_markers(root, LEGACY, out_dir=out_dir)
    payload = {
        "status": "ok" if res.state == "hoan_tat" else res.state,
        "project": str(root),
        "graph_db": str(db_path),
        "files": files_count,
        "nodes": res.nodes,
        "edges": res.edges,
        "unresolved": res.unresolved,
        "seconds": round(res.seconds, 3),
    }
    text = f"Indexed {root.name}: {files_count} files, {res.nodes} nodes, {res.edges} edges in {res.seconds:.2f}s"
    _emit(payload, text, args.as_json)
    return 0 if res.state == "hoan_tat" else 1


def _thin_refresh(args: argparse.Namespace) -> int:
    code, out = _refresh(args.project.expanduser().resolve(), args.data_dir)
    if code == 0:
        text = (
            f"Refresh {out.get('status')}: +{out.get('added', 0)} "
            f"~{out.get('changed', 0)} -{out.get('removed', 0)} ({out.get('seconds', 0)}s)"
        )
        _emit(out, text, args.as_json)
    elif args.as_json:
        print(json.dumps(out, ensure_ascii=False))
    return code


def _thin_query(args: argparse.Namespace) -> int:
    from nexgraph_engine.analysis.query.ask import ask_graph
    from nexgraph_engine.analysis.query.explore import explore
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.interfaces.mcp.markdown_format import format_explore_markdown
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db

    root = args.project.expanduser().resolve()
    try:
        db = resolve_graph_db(root, args.data_dir)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3
    with closing(open_graph_db(db, read_only=True)) as conn:
        store = GraphStore(conn)
        if not store.has_published_graph():
            print(f"Dự án chưa được lập chỉ mục xong: {root}", file=sys.stderr)
            return 3
        try:
            if args.mode == "explore":
                out = explore(
                    store,
                    root,
                    args.question,
                    budget=max(500, min(args.budget, 20_000)),
                    session_id=args.session_id,
                    include_blast_radius=args.blast_radius,
                )
                text = format_explore_markdown(out)
            else:
                out = ask_graph(store, args.question, max(1, min(args.depth, 6)),
                                max(1, min(args.budget, 100_000)), args.mode)
                node_lines = [f"- {n['label']} ({n.get('file') or '-'})" for n in out.get("nodes", [])[:30]]
                text = f"Seeds: {len(out.get('seeds', []))}, Nodes: {len(out.get('nodes', []))}, Edges: {len(out.get('edges', []))}\n" + "\n".join(node_lines)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    _emit(out, text, args.as_json)
    return 0


def _thin_impact(args: argparse.Namespace) -> int:
    from nexgraph_engine.analysis.query.affected import affected_query
    from nexgraph_engine.analysis.query.contracts import changes_json
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.interfaces.mcp.markdown_format import format_affected_markdown
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db

    root = args.project.expanduser().resolve()
    try:
        db = resolve_graph_db(root, args.data_dir)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3
    with closing(open_graph_db(db, read_only=True)) as conn:
        store = GraphStore(conn)
        if not store.has_published_graph():
            print(f"Dự án chưa được lập chỉ mục xong: {root}", file=sys.stderr)
            return 3
        if args.target:
            try:
                out = affected_query(
                    store,
                    args.target,
                    root=root,
                    relation_filter=args.relation or None,
                    depth=args.depth,
                    exclude_hubs=args.exclude_hubs,
                )
            except ValueError as exc:
                print(str(exc), file=sys.stderr)
                return 2
            text = format_affected_markdown(out)
        else:
            out = changes_json(store, root)
            text = (
                f"Changed files: {len(out.get('changed_files', []))}, "
                f"changed nodes: {len(out.get('changed_nodes', []))}, "
                f"impacted: {len(out.get('impacted', []))}, "
                f"tests: {len(out.get('tests', []))}, "
                f"test_gaps: {len(out.get('test_gaps', []))}"
            )
    _emit(out, text, args.as_json)
    return 0


def _thin_export(args: argparse.Namespace) -> int:
    from nexgraph_engine.analysis.bridge.to_nx import Scope
    from nexgraph_engine.analysis.export.run import export_graph
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db

    root = args.project.expanduser().resolve()
    try:
        db = resolve_graph_db(root, args.data_dir)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3
    out_dir = (args.output.expanduser().resolve() if args.output is not None else root / ".nexgraph" / "exports")
    out_dir.mkdir(parents=True, exist_ok=True)
    with closing(open_graph_db(db, read_only=True)) as conn:
        store = GraphStore(conn)
        if not store.has_published_graph():
            print(f"Dự án chưa được lập chỉ mục xong: {root}", file=sys.stderr)
            return 3
        try:
            scope = Scope(kind=args.scope, value=args.scope_value)
            res = export_graph(store, args.format, scope, out_dir, root.name, lang=args.lang)
        except (ValueError, KeyError) as exc:
            print(str(exc), file=sys.stderr)
            return 2
    payload = {"status": "ok", "format": args.format, "files": res.files, "truncated": res.truncated}
    _emit(payload, "\n".join(res.files), args.as_json)
    return 0


def _thin_diagnose(args: argparse.Namespace) -> int:
    from nexgraph_engine.analysis.arch.cycles import import_cycles
    from nexgraph_engine.analysis.changes.freshness import freshness
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db

    root = args.project.expanduser().resolve()
    try:
        db = resolve_graph_db(root, args.data_dir)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3
    with closing(open_graph_db(db, read_only=True)) as conn:
        store = GraphStore(conn)
        if not store.has_published_graph():
            print(f"Dự án chưa được lập chỉ mục xong: {root}", file=sys.stderr)
            return 3
        schema_version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        stats = store.stats()
        conf_rows = conn.execute("SELECT muc_tin_cay, count(*) FROM canh GROUP BY muc_tin_cay").fetchall()
        confidence = {str(r[0]): int(r[1]) for r in conf_rows}
        # Chẩn đoán đa cạnh song song (multigraph SQL < 5 ms, nền cho v0.3.1 schema v10).
        parallel_row = conn.execute(
            "SELECT count(*) AS pairs, coalesce(sum(cnt - 1), 0) AS extra_edges FROM ("
            " SELECT ma_nut_nguon, ma_nut_dich, count(*) AS cnt FROM canh"
            " GROUP BY ma_nut_nguon, ma_nut_dich HAVING count(*) > 1)"
        ).fetchone()
        orphan_count = int(conn.execute(
            "SELECT count(*) FROM nut n WHERE n.loai_nut NOT IN ('file', 'directory', 'repository')"
            " AND NOT EXISTS (SELECT 1 FROM canh c WHERE c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut)"
        ).fetchone()[0])
        cycles = import_cycles(conn)
        fresh = freshness(store, root)

    parallel_pairs = int(parallel_row["pairs"]) if parallel_row else 0
    parallel_extra = int(parallel_row["extra_edges"]) if parallel_row else 0
    warnings: list[str] = []
    if fresh.get("stale"):
        warnings.append("Graph is stale compared to working tree / git HEAD")
    if parallel_extra > 0:
        warnings.append(f"{parallel_extra} parallel edges across {parallel_pairs} node pairs would be compressed in simple-graph export")
    if cycles:
        warnings.append(f"Detected {len(cycles)} import cycle(s)")

    total_nodes = sum(stats.get("nodes_by_kind", {}).values())
    total_edges = sum(stats.get("edges_by_type", {}).values())
    payload = {
        "status": "ok",
        "project": str(root),
        "schema_version": schema_version,
        "files": stats["files"],
        "nodes": total_nodes,
        "edges": total_edges,
        "stale": bool(fresh.get("stale")),
        "confidence": confidence,
        "multigraph": {
            "parallel_node_pairs": parallel_pairs,
            "compressed_if_simple": parallel_extra,
        },
        "orphan_nodes": orphan_count,
        "import_cycles": len(cycles),
        "warnings": warnings,
    }
    text = (
        f"Diagnose {root.name} (schema v{schema_version}): "
        f"{stats['files']} files, {total_nodes} nodes, {total_edges} edges, "
        f"stale={payload['stale']}, parallel_pairs={parallel_pairs} (extra={parallel_extra}), "
        f"orphans={orphan_count}, cycles={len(cycles)}"
    )
    _emit(payload, text, args.as_json)
    return 0


def _merge_graph_json_3way(base_data: dict, ours_data: dict, theirs_data: dict) -> tuple[dict, dict]:
    """Trộn 3 chiều tệp đồ thị JSON theo quy tắc chống nút ma (#2418) và không tạo cạnh treo."""
    def _edges_of(doc: dict) -> tuple[str, list[dict]]:
        if "links" in doc:
            return "links", list(doc.get("links") or [])
        return "edges", list(doc.get("edges") or [])

    base_nodes = {str(n["id"]): n for n in (base_data.get("nodes") or []) if isinstance(n, dict) and "id" in n}
    ours_nodes = {str(n["id"]): n for n in (ours_data.get("nodes") or []) if isinstance(n, dict) and "id" in n}
    theirs_nodes = {str(n["id"]): n for n in (theirs_data.get("nodes") or []) if isinstance(n, dict) and "id" in n}

    merged_nodes: dict[str, dict] = {}
    deleted_count = 0
    for nid in sorted(set(base_nodes) | set(ours_nodes) | set(theirs_nodes)):
        in_base, in_ours, in_theirs = nid in base_nodes, nid in ours_nodes, nid in theirs_nodes
        if in_ours and in_theirs:
            # Nếu cả hai sửa cùng nút, giữ bản `ours` đồng thời hợp nhất trường chỉ có ở `theirs`.
            merged_nodes[nid] = {**theirs_nodes[nid], **ours_nodes[nid]}
        elif in_ours:
            if in_base and ours_nodes[nid] == base_nodes[nid]:
                # `theirs` xoá nút chưa bị `ours` sửa -> giữ trạng thái đã xoá (chống nút ma #2418).
                deleted_count += 1
            else:
                merged_nodes[nid] = ours_nodes[nid]
        elif in_theirs:
            if in_base and theirs_nodes[nid] == base_nodes[nid]:
                # `ours` xoá nút chưa bị `theirs` sửa -> giữ trạng thái đã xoá (chống nút ma #2418).
                deleted_count += 1
            else:
                merged_nodes[nid] = theirs_nodes[nid]

    edge_key_name, ours_edges_list = _edges_of(ours_data)
    _, base_edges_list = _edges_of(base_data)
    _, theirs_edges_list = _edges_of(theirs_data)

    def _ekey(e: dict) -> tuple[str, str, str]:
        return (str(e.get("source", "")), str(e.get("target", "")), str(e.get("relation") or e.get("type") or ""))

    base_edges = {_ekey(e): e for e in base_edges_list if isinstance(e, dict)}
    ours_edges = {_ekey(e): e for e in ours_edges_list if isinstance(e, dict)}
    theirs_edges = {_ekey(e): e for e in theirs_edges_list if isinstance(e, dict)}

    merged_edges: list[dict] = []
    dangling_dropped = 0
    for key in sorted(set(base_edges) | set(ours_edges) | set(theirs_edges)):
        src, dst, _ = key
        if src not in merged_nodes or dst not in merged_nodes:
            dangling_dropped += 1
            continue
        in_base, in_ours, in_theirs = key in base_edges, key in ours_edges, key in theirs_edges
        if in_ours and in_theirs:
            merged_edges.append({**theirs_edges[key], **ours_edges[key]})
        elif in_ours and not (in_base and ours_edges[key] == base_edges[key]):
            merged_edges.append(ours_edges[key])
        elif in_theirs and not (in_base and theirs_edges[key] == base_edges[key]):
            merged_edges.append(theirs_edges[key])

    merged = {**theirs_data, **ours_data}
    merged["nodes"] = [merged_nodes[k] for k in sorted(merged_nodes)]
    merged[edge_key_name] = merged_edges
    stats = {
        "nodes": len(merged["nodes"]),
        "edges": len(merged_edges),
        "deleted_propagated": deleted_count,
        "dangling_edges_dropped": dangling_dropped,
    }
    return merged, stats


def _thin_merge_driver(args: argparse.Namespace) -> int:
    try:
        base_data = json.loads(args.base.read_text(encoding="utf-8"))
        ours_data = json.loads(args.ours.read_text(encoding="utf-8"))
        theirs_data = json.loads(args.theirs.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"Không đọc được tệp đồ thị đầu vào: {exc}", file=sys.stderr)
        return 2
    if not all(isinstance(d, dict) for d in (base_data, ours_data, theirs_data)):
        print("Tệp đồ thị đầu vào phải là đối tượng JSON", file=sys.stderr)
        return 2
    merged, stats = _merge_graph_json_3way(base_data, ours_data, theirs_data)
    target = args.output if args.output is not None else args.ours
    target.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    payload = {"status": "ok", "output": str(target), **stats}
    text = (
        f"Merged graph -> {target}: {stats['nodes']} nodes, {stats['edges']} edges "
        f"(deletions propagated={stats['deleted_propagated']}, dangling dropped={stats['dangling_edges_dropped']})"
    )
    _emit(payload, text, args.as_json)
    return 0


def _thin_mcp(args: argparse.Namespace) -> int:
    from nexgraph_engine.core.logging_setup import configure_logging
    from nexgraph_engine.interfaces.mcp.server import ProjectNotIndexed, run_http, run_stdio

    configure_logging()
    key = ""
    if args.http:
        key = os.environ.get("NEXGRAPH_MCP_KEY", "")
        if len(key) < MIN_TOKEN_LEN:
            print("NEXGRAPH_MCP_KEY is required (>=32 chars)", file=sys.stderr)
            return 2
    try:
        if args.http:
            return run_http(args.project, args.data_dir, args.port, key, args.global_graph,
                            compact_tools=args.compact_tools)
        return run_stdio(args.project, args.data_dir, args.global_graph, args.file_guard,
                         compact_tools=args.compact_tools)
    except ProjectNotIndexed as exc:
        print(str(exc), file=sys.stderr)
        return 3


_THIN_DISPATCH = {
    "index": _thin_index,
    "refresh": _thin_refresh,
    "query": _thin_query,
    "impact": _thin_impact,
    "export": _thin_export,
    "diagnose": _thin_diagnose,
    "mcp": _thin_mcp,
    "merge-driver": _thin_merge_driver,
}


def thin_main(argv: list[str] | None = None) -> int:
    """Điểm vào công khai cho lệnh CLI mỏng `nexgraph` (1C)."""
    multiprocessing.freeze_support()
    args = _build_thin_parser().parse_args(sys.argv[1:] if argv is None else argv)
    handler = _THIN_DISPATCH.get(args.command)
    return handler(args) if handler is not None else 2


if __name__ == "__main__":
    raise SystemExit(main())
