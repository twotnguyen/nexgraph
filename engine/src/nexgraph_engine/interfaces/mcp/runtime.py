"""Ngữ cảnh chạy chung cho các nhóm tool MCP của NexGraph (ADR 0002, ADR 0025)."""
from __future__ import annotations

import asyncio
import math
import os
import sqlite3
from collections.abc import Callable
from pathlib import Path
from typing import Any

import anyio.to_thread
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import ToolAnnotations

from nexgraph_engine.analysis.query.common import nodes_by_pk
from nexgraph_engine.analysis.query.contracts import node_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.sources import sources_root
from nexgraph_engine.interfaces.hook_guard import fresh_project
from nexgraph_engine.interfaces.mcp import graphify_view
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectNotIndexed, resolve_graph_db

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
# Ngoại lệ duy nhất (ADR 0019): `remember` ghi bảng ký ức trong CSDL của NexGraph, không ghi tệp dự án.
WRITES_MEMORY = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False)

#: Chốt "tra đồ thị trước" cho tool tệp (tương đương `graphify hook-guard [--strict]` cho agent ngoài).
FILE_GUARD_MODES = ("off", "nudge", "strict")
#: F2: mốc engine ghi khi `graph.json` không còn khớp SQLite sau refresh cấu trúc.
GRAPH_JSON_STALE_MARKER = ".graph.json.stale"
FILE_GUARD_NUDGE = (
    "NexGraph: phiên này chưa tra đồ thị. `query_graph` (câu hỏi tự do), `get_context` (đoạn mã liên quan "
    "nhất), `search` hoặc `find` chỉ ra tệp và dòng cần xem, ít token hơn đọc hay grep tệp thô."
)
FILE_GUARD_DENY = (
    "NexGraph: tra đồ thị trước khi đọc hoặc tìm tệp thô. Gọi `query_graph`, `get_context`, `search` hoặc "
    "`find` để định hướng, rồi gọi lại tool này: lần sau được phép. Mỗi phiên chỉ chặn một lần."
)


async def run_off_loop(work: Callable[[], Any]) -> Any:
    # anyio thay vì asyncio.to_thread: cùng bộ giới hạn luồng FastMCP dùng; cho phép huỷ khi quá thời gian.
    return await anyio.to_thread.run_sync(work, abandon_on_cancel=True)


async def offload(tool_name: str, work: Callable[[], Any]) -> Any:
    """Chạy thân tool ngoài vòng sự kiện stdio, có giới hạn thời gian tuỳ chọn (NEXGRAPH_MCP_TIMEOUT giây)."""
    raw_timeout = os.environ.get("NEXGRAPH_MCP_TIMEOUT", "0") or "0"
    try:
        timeout = float(raw_timeout)
    except ValueError:
        timeout = 0.0
    if not math.isfinite(timeout) or timeout <= 0:
        return await run_off_loop(work)
    try:
        return await asyncio.wait_for(run_off_loop(work), timeout=timeout)
    except TimeoutError as exc:
        raise ToolError(f"{tool_name} quá {timeout:g}s") from exc


def blocked_nodes(G: Any, policy: SourcePolicy) -> set[str]:
    """Id các nút có `source_file` bị chính sách loại; nút không có tệp thì giữ lại."""
    allowed: dict[str, bool] = {}
    dropped: set[str] = set()
    for node_id, data in G.nodes(data=True):
        source_file = data.get("source_file")
        if not source_file:
            continue
        name = str(source_file).replace("\\", "/")  # chuẩn hoá như đường dẫn trong graph.db
        ok = allowed.get(name)
        if ok is None:
            ok = policy.allows(name)
            allowed[name] = ok
        if not ok:
            dropped.add(node_id)
    return dropped


def community_json(store: GraphStore, community_id: str, limit: int) -> dict:
    raw = community_id[4:] if community_id.startswith("com:") else ""
    # int() trên hàng nghìn chữ số ném ValueError (và giới hạn chuyển đổi của Python): chặn từ độ dài.
    valid = raw.isdigit() and len(raw) <= 10
    row = store.conn.execute("SELECT ma_khoi, ten, do_gan_ket FROM khoi_kien_truc WHERE ma_khoi = ?",
                             (int(raw),)).fetchone() if valid else None
    if row is None:
        raise ToolError(f"Không có cộng đồng {community_id}")
    pks = [r[0] for r in store.conn.execute(
        "SELECT ma_nut FROM nut WHERE ma_khoi = ? ORDER BY ma_nut", (row["ma_khoi"],))]
    nodes = [{**node_json(n), "community": community_id} for n in nodes_by_pk(store, pks[:limit])]
    return {"community": {"id": community_id, "label": row["ten"], "size": len(pks),
                          "cohesion": row["do_gan_ket"]},
            "nodes": nodes, "truncated": len(pks) > limit}


class McpRuntime:
    """Trạng thái dùng chung của một phiên MCP (CSDL, SourcePolicy, lớp xem vendor và chốt file_guard)."""

    def __init__(
        self,
        *,
        root: Path,
        graph_db: Path,
        data_dir: Path | None,
        file_guard: str,
        ask_graph_fn: Callable[..., dict],
        find_paths_fn: Callable[..., dict],
    ) -> None:
        self.root = root
        self.root_resolved = root.resolve()
        self.graph_db = graph_db
        self.data_dir = data_dir
        self.file_guard = file_guard
        self.ask_graph_fn = ask_graph_fn
        self.find_paths_fn = find_paths_fn
        # Trạng thái của một tiến trình MCP (một agent): đã tra đồ thị chưa, đã chặn tool tệp lần nào chưa.
        self.guard_state: dict[str, bool] = {"consulted": False, "denied": False}
        self._pid_cache: list[str] = []
        # F2: view dựng từ SQLite khi `graph.json` cũ/mất, cache theo (lần chạy, chính sách nguồn).
        self._sqlite_view: tuple[tuple, graphify_view.LoadedGraph] | None = None

    @property
    def storage_dir(self) -> Path | None:
        """Thư mục lưu đồ thị ngoài dự án (`app_dir`) khi dự án chỉ đọc; None khi lưu tại `<root>/.nexgraph/`."""
        in_project = (self.root_resolved / graphify_view.OUT_DIR_NAME / "graph.db").resolve()
        db_resolved = self.graph_db.resolve()
        return db_resolved.parent if db_resolved != in_project else None

    def src(self, store: GraphStore) -> Path | None:
        """Gốc phụ `sources/` (nguồn tải từ URL, W6)."""
        return sources_root(self.data_dir, store.project_id())

    def run_sync(
        self,
        tool_name: str,
        body: Callable[[GraphStore], Any],
        guard: tuple[str, ...] = (),
        *,
        mark_consulted: bool = True,
    ) -> Any:
        try:
            conn = open_graph_db(self.graph_db, read_only=True)
        except (sqlite3.Error, OSError) as exc:
            raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
        try:
            store = GraphStore(conn)
            if not store.has_published_graph():
                raise ToolError("Dự án chưa được lập chỉ mục xong")
            model = ModelGraph(store, self.root, source=SourcePolicy(self.root, store.last_exclude()))
            # Như HTTP: hỏi thẳng về nút bị loại khỏi ngữ cảnh AI thì từ chối, kể cả khi láng giềng của nó hiển thị được.
            if not all(model.allows_node(node_id) for node_id in guard):
                raise protected_source()
            result = model.filter(body(store))
            if mark_consulted:
                self.guard_state["consulted"] = True
            return result
        except ApiError as exc:  # lỗi nghiệp vụ dùng chung với HTTP -> lỗi tool đọc được
            raise ToolError(exc.message) from exc
        finally:
            conn.close()

    async def run(
        self,
        tool_name: str,
        body: Callable[[GraphStore], Any],
        guard: tuple[str, ...] = (),
        *,
        mark_consulted: bool = True,
    ) -> Any:
        return await offload(tool_name, lambda: self.run_sync(tool_name, body, guard, mark_consulted=mark_consulted))

    def project_id(self) -> str | None:
        """Id dự án trong graph.db, đọc một lần; None khi chưa có CSDL."""
        if self._pid_cache:
            return self._pid_cache[0]
        try:
            conn = open_graph_db(self.graph_db, read_only=True)
        except (sqlite3.Error, OSError):
            return None
        try:
            pid = GraphStore(conn).project_id()
        finally:
            conn.close()
        if pid:
            self._pid_cache.append(pid)
        return pid

    def source_policy(self, project_root: Path) -> tuple[SourcePolicy, tuple]:
        """Chính sách nguồn của dự án + khoá cache cho lớp xem vendor."""
        exclude: list[str] = []
        try:
            db = resolve_graph_db(project_root, self.data_dir if project_root == self.root_resolved else None)
            conn = open_graph_db(db, read_only=True)
        except (ProjectNotIndexed, sqlite3.Error, OSError):
            pass
        else:
            try:
                exclude = GraphStore(conn).last_exclude()
            finally:
                conn.close()
        try:
            gitignore = (project_root / ".gitignore").stat().st_mtime_ns
        except OSError:
            gitignore = 0
        return SourcePolicy(project_root, exclude), (str(project_root), tuple(exclude), gitignore)

    def check_project_path(self, project_path: str | None) -> None:
        if not project_path:
            return
        try:
            requested: Path | None = Path(project_path).expanduser().resolve()
        except (OSError, RuntimeError, ValueError):
            requested = None
        if requested != self.root_resolved:
            raise ToolError("project_path chỉ nhận thư mục của dự án đang mở")

    def vendor_view(self, project_path: str | None) -> graphify_view.LoadedGraph | None:
        """Đồ thị vendor của dự án hiện tại (`.nexgraph/` hoặc `app_dir`).

        None khi dựng bằng đường nhóm (P4), khi chưa có dữ liệu. F2: nếu `graph.json` cũ/mất mà SQLite
        đã có dữ liệu mới hơn, trả view dựng tương đương từ SQLite thay vì dữ liệu cũ.
        """
        from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy

        project_root = self.root_resolved
        self.check_project_path(project_path)
        out_dir = self.storage_dir
        if built_with_legacy(project_root, out_dir=out_dir):
            return None
        try:
            graph_path = graphify_view.graph_json_path(project_root, out_dir=out_dir)
            if graph_path.is_symlink() or (out_dir is not None and out_dir.is_symlink()):
                return None
            graph_real = graph_path.resolve()
            allowed_base = out_dir.resolve() if out_dir is not None else project_root
            graph_real.relative_to(allowed_base)
        except (OSError, RuntimeError, ValueError):
            return None
        out = out_dir if out_dir is not None else project_root / graphify_view.OUT_DIR_NAME
        policy, key = self.source_policy(project_root)
        stale_marker = (out / GRAPH_JSON_STALE_MARKER).is_file()
        json_exists = graph_path.is_file()
        from nexgraph_engine.indexing.index.pipeline_state import is_compat_build

        compat = is_compat_build(project_root, out_dir=out_dir)
        if stale_marker or (compat and not json_exists):
            # F2: JSON cũ/mất của dự án Graphify thì chỉ nguồn SQLite mới được coi là đúng.
            # Không rơi về đọc JSON cũ khi không mở/xác thực được SQLite.
            fresh = self._sqlite_vendor_view(
                project_root, graph_path, policy, key, out_dir,
                graph_json_exists=json_exists,
            )
            if fresh is None:
                raise ToolError("Không xác nhận được dữ liệu đồ thị mới từ SQLite")
            return fresh
        if not json_exists:
            return None
        view = graphify_view.view_for(project_root, out_dir=out_dir)
        if view.get() is None:
            if compat:
                fresh = self._sqlite_vendor_view(
                    project_root, graph_path, policy, key, out_dir,
                    graph_json_exists=True,
                )
                if fresh is not None:
                    return fresh
            return None
        return view.policy_view(key, lambda graph: blocked_nodes(graph, policy))

    def _db_fingerprint(self) -> tuple:
        """Dấu vân tay tệp SQLite (kể cả WAL) để cache không dùng lại view cũ khi CSDL được dựng lại."""
        parts: list[tuple[int, int] | None] = []
        for suffix in ("", "-wal"):
            try:
                st = Path(f"{self.graph_db}{suffix}").stat()
                parts.append((st.st_mtime_ns, st.st_size))
            except OSError:
                parts.append(None)
        return tuple(parts)

    def _sqlite_vendor_view(self, project_root: Path, graph_path: Path, policy: Any, key: tuple,
                            out_dir: Path | None, *, graph_json_exists: bool) -> graphify_view.LoadedGraph | None:
        """F2: dựng view Graphify tương đương từ SQLite; cache theo CSDL + lần chạy + chính sách nguồn."""
        from nexgraph_engine.indexing.index.pipeline_state import GRAPHIFY, built_pipeline, is_compat_build

        def unavailable(reason: str) -> ToolError:
            return ToolError(f"Không xác nhận được dữ liệu đồ thị mới từ SQLite: {reason}")

        # Không có graph.json và cũng không có mốc compat: đồ thị có thể do đường nhóm/hand-seed dựng —
        # giữ nguyên hành vi SQLite JSON của NexGraph (P4), không tự nhận là Graphify chỉ vì có nút.
        if not graph_json_exists and not is_compat_build(project_root, out_dir=out_dir):
            raise unavailable("chưa có graph.json hoặc mốc compat")

        fingerprint = self._db_fingerprint()
        try:
            conn = open_graph_db(self.graph_db, read_only=True)
        except (sqlite3.Error, OSError) as exc:
            raise unavailable(f"không mở được CSDL ({type(exc).__name__}: {exc})") from exc
        try:
            store = GraphStore(conn)
            if not store.has_published_graph():
                raise unavailable("CSDL chưa có đồ thị công bố")
            # Đồ thị dựng bằng đường nhóm phải giữ nguyên hành vi SQLite/JSON của NexGraph (P4).
            if built_pipeline(store, project_root, out_dir=out_dir) != GRAPHIFY:
                raise unavailable("đường dựng CSDL không phải Graphify")
            row = conn.execute(
                "SELECT max(ma_lan) FROM lan_lap_chi_muc WHERE trang_thai = 'hoan_tat'"
            ).fetchone()
            run_key = row[0] if row is not None else None
            cache_key = (fingerprint, run_key, key)
            if self._sqlite_view is not None and self._sqlite_view[0] == cache_key:
                return self._sqlite_view[1]
            entry = graphify_view.loaded_graph_from_store(
                store, project_root, graph_path,
                compute_drop=lambda graph: blocked_nodes(graph, policy),
            )
            if entry is not None:
                self._sqlite_view = (cache_key, entry)
            return entry
        except (sqlite3.Error, OSError) as exc:
            raise unavailable(f"lỗi đọc CSDL ({type(exc).__name__}: {exc})") from exc
        finally:
            conn.close()

    def vendor_text(self, tool_name: str, arguments: dict, project_path: str | None) -> str | None:
        """Văn bản của tool vendor đã đổi tên hiển thị; None để rơi về hành vi SQLite của NexGraph (P4)."""
        from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy

        loaded = self.vendor_view(project_path)
        if loaded is None:
            if project_path and not built_with_legacy(self.root_resolved, out_dir=self.storage_dir):
                raise ToolError(
                    f"Không tìm thấy {graphify_view.OUT_DIR_NAME}/{graphify_view.GRAPH_JSON_NAME} "
                    f"trong {project_path}")
            return None
        try:
            text = graphify_view.HANDLERS[tool_name](loaded, arguments)
        except graphify_view.VendorToolError as exc:
            raise ToolError(str(exc)) from exc
        except Exception as exc:
            return f"Error executing {tool_name}: {exc}"
        self.guard_state["consulted"] = True
        return graphify_view.rebrand_text(text)

    def files_policy(self) -> SourcePolicy:
        """Chính sách nguồn cho tool tệp: mẫu loại trừ AI của lần lập chỉ mục gần nhất."""
        try:
            conn = open_graph_db(self.graph_db, read_only=True)
        except (sqlite3.Error, OSError) as exc:
            raise ToolError(f"Không mở được dữ liệu đồ thị: {exc}") from exc
        try:
            store = GraphStore(conn)
            if not store.has_published_graph():
                raise ToolError("Dự án chưa được lập chỉ mục xong")
            return SourcePolicy(self.root, store.last_exclude())
        except ApiError as exc:
            raise ToolError(exc.message) from exc
        finally:
            conn.close()

    def file_guard_hint(self, read_target: str | None) -> str | None:
        """Chốt "tra đồ thị trước": None khi cho qua im lặng; chuỗi nhắc khi cho qua kèm lời nhắc."""
        if self.file_guard == "off" or self.guard_state["consulted"]:
            return None
        try:
            path = None
            if read_target is not None:  # read_file; grep/glob truyền None (tìm trên cả cây)
                name = read_target.strip().replace("\\", "/").strip("/")
                path = self.root / name if name and name != "." else self.root
                if path.is_dir():
                    return None  # liệt kê thư mục là định hướng, không phải đọc tệp thô
            if fresh_project(self.root, self.data_dir, path) is None:
                return None
        except Exception:
            return None
        if self.file_guard == "strict" and not self.guard_state["denied"]:
            self.guard_state["denied"] = True
            raise ToolError(FILE_GUARD_DENY)
        return FILE_GUARD_NUDGE

    async def run_files(self, tool_name: str, body: Callable[[SourcePolicy], Any],
                        read_target: str | None = None) -> Any:
        """Tool tệp không cần đồ thị đã xuất bản: đọc thẳng đĩa, mọi đường dẫn qua `SourcePolicy`."""
        def work() -> Any:
            policy = self.files_policy()
            # Nếu đường dẫn bị SourcePolicy chặn, để body(policy) ném protected_source trước khi kích file_guard.
            target_allowed = True
            if read_target is not None:
                norm = read_target.strip().replace("\\", "/")
                while norm.startswith("./"):
                    norm = norm[2:]
                if norm and norm != "." and not policy.allows(norm):
                    target_allowed = False
            # Chốt strict phải chặn TRƯỚC khi đọc tệp / quét đĩa để không tốn I/O vô ích.
            hint = self.file_guard_hint(read_target) if target_allowed else None
            try:
                result = body(policy)
            except ApiError as exc:
                raise ToolError(exc.message) from exc
            return {**result, "hint": hint} if hint else result

        return await offload(tool_name, work)
