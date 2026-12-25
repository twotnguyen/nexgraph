"""Nhóm tool MCP cho chế độ `--global` (W8): `list_repositories` và `query_graph` liên repo."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.analysis.global_graph.link import cross_repo_edges, visible_cross_repo
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.global_graph.view import contracts_global
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.interfaces.hook_guard import touch_query_stamp
from nexgraph_engine.interfaces.mcp.runtime import READ_ONLY, McpRuntime, offload
from nexgraph_engine.interfaces.mcp.tools_query import apply_query_graph_filters
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectNotIndexed, ProjectRegistry


def _resolve_target_repo(
    repository: str | None,
    *,
    rt: McpRuntime,
    registry: ProjectRegistry,
    repos: list[dict],
) -> tuple[str | None, Path, Path]:
    if repository is None:
        return None, rt.graph_db, rt.root
    found = [r for r in repos if repository in (r["project_id"], r["name"])]
    if len(found) != 1 or not found[0]["available"]:
        raise ToolError(f"Không có dự án {repository} trong graph chung (gọi list_repositories)")
    info = registry.get(found[0]["project_id"])
    if info is None:
        raise ToolError(f"Không có dự án {repository} trong graph chung (gọi list_repositories)")
    return info.project_id, info.graph_db, info.path


def _check_target_project_path(project_path: str | None, base: Path) -> None:
    if not project_path:
        return
    try:
        requested: Path | None = Path(project_path).expanduser().resolve()
    except (OSError, RuntimeError, ValueError):
        requested = None
    if requested != base.resolve():
        raise ToolError("project_path chỉ nhận thư mục của dự án đang mở")


def register_global_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    """`--global` (W8): thêm `list_repositories`, thay `query_graph` bằng bản nhận `repository`. Đều chỉ đọc."""
    if rt.data_dir is None:
        raise ProjectNotIndexed("--global cần --data-dir (graph chung nằm ở <data_dir>/global.db)")
    data_dir = rt.data_dir
    registry = ProjectRegistry(data_dir, read_only=True)
    store_global = GlobalStore(data_dir)

    def repositories() -> list[dict]:
        edges = store_global.edges(read_only=True)
        out = []
        for pid, _ in store_global.members(read_only=True):
            info = registry.get(pid)
            out.append({"project_id": pid, "name": info.name if info else None,
                        "available": bool(info and info.path.is_dir() and info.graph_db.is_file()),
                        "current": bool(info and info.graph_db.resolve() == rt.graph_db.resolve()),
                        "cross_edges": sum(pid in (e["du_an_nguon"], e["du_an_dich"]) for e in edges)})
        return out

    @mcp.tool(annotations=READ_ONLY)
    async def list_repositories() -> list[dict]:
        """Các dự án trong graph chung (id, tên, còn mở được không, có phải dự án hiện tại, số cạnh liên repo)."""
        return await offload("list_repositories", repositories)

    mcp.remove_tool("query_graph")

    @mcp.tool(annotations=READ_ONLY, name="query_graph")
    async def query_graph_global(question: str | None = None, depth: int | None = None, budget: int | None = None,
                                 mode: Literal["bfs", "dfs"] = "bfs", repository: str | None = None,
                                 token_budget: int | None = None, context_filter: list[str] | None = None,
                                 demote_docs: bool = True, project_path: str | None = None,
                                 view: Literal["contracts"] | None = None,
                                 protocol: str | None = None, status: str | None = None,
                                 repo_id: str | None = None, project_id: str | None = None,
                                 cursor: str | None = None, limit: int = 50,
                                 q: str | None = None) -> dict:
        """Hỏi đồ thị bằng câu tự do hoặc liệt kê hợp đồng liên repo (`view="contracts"`).
        `repository` = id hoặc tên dự án trong graph chung (xem `list_repositories`); bỏ trống là dự án hiện tại.
        Khi `view="contracts"`, hỗ trợ `protocol`, `status`, `repo_id`/`project_id`, `cursor`, `limit`, `q`."""
        if view == "contracts":
            def contracts_work() -> dict:
                effective_repo = repo_id if repo_id is not None else project_id
                effective_q = q if q is not None else question
                try:
                    res = contracts_global(
                        data_dir,
                        registry,
                        cursor=cursor,
                        limit=max(1, min(limit, 200)),
                        protocol=protocol,
                        status=status,
                        repo_id=effective_repo,
                        for_model=True,
                        q=effective_q,
                    )
                except ApiError as exc:
                    raise ToolError(exc.message) from exc
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc
                rt.guard_state["consulted"] = True
                return res

            return await offload("query_graph", contracts_work)

        if view is not None:
            raise ToolError(f"view không hợp lệ: {view}")
        if not question or not question.strip():
            raise ToolError("Cần truyền `question` khi không dùng `view='contracts'`")

        def work() -> dict:
            pid, db, base = _resolve_target_repo(repository, rt=rt, registry=registry, repos=repositories())
            _check_target_project_path(project_path, base)
            effective_budget = budget if budget is not None else (2000 if token_budget is None else token_budget)
            effective_depth = 2 if depth is None else depth
            try:
                conn = open_graph_db(db, read_only=True)
            except (sqlite3.Error, OSError) as exc:
                raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
            try:
                s = GraphStore(conn)
                if not s.has_published_graph():
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                resolved_pid = pid or s.project_id()
                if not resolved_pid:
                    raise ToolError("Dự án chưa được lập chỉ mục xong")
                try:
                    out = rt.ask_graph_fn(s, question, max(1, min(effective_depth, 6)),
                                          max(1, min(effective_budget, 100_000)), mode)
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc
                policy = SourcePolicy(base, s.last_exclude())
                out = apply_query_graph_filters(
                    s,
                    out,
                    question=question,
                    context_filter=context_filter,
                    demote_docs=demote_docs,
                    source=policy,
                )
                touch_query_stamp(data_dir, resolved_pid)
                rt.guard_state["consulted"] = True
                # Lọc trước rồi mới lấy id: nút bị loại khỏi AI không được dẫn sang cạnh liên repo.
                shown = ModelGraph(s, base, source=policy).filter({**out, "repository": resolved_pid})
                ids = [n["id"] for n in shown.get("nodes", [])]
                cross = visible_cross_repo(data_dir, resolved_pid, cross_repo_edges(data_dir, resolved_pid, ids))
                return {**shown, "cross_repo": [{k: e[k] for k in ("project_id", "node_id", "via", "direction",
                                                                    "type", "subtype")} for e in cross]}
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            finally:
                conn.close()

        return await offload("query_graph", work)
