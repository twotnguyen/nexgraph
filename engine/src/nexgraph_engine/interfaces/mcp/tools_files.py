"""Nhóm tool MCP đọc mã, tệp nguồn và tệp bảng (`read_code`, `read_file`, `grep`, `glob`, `inspect_tabular_file`)."""
from __future__ import annotations

from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from nexgraph_engine.analysis.query import project_files
from nexgraph_engine.analysis.query.contracts import read_code as read_code_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.query.tabular import (
    DEFAULT_LIMIT,
    DEFAULT_MAX_CELL_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES,
    SortDir,
    TabularFormat,
    inspect_tabular_file as inspect_tabular_file_data,
)
from nexgraph_engine.core.schema.db import UnsafeDatabasePathError
from nexgraph_engine.interfaces.mcp.runtime import READ_ONLY, McpRuntime


def register_file_tools(mcp: FastMCP, rt: McpRuntime) -> None:
    @mcp.tool(annotations=READ_ONLY)
    async def read_code(file: str, start: int | None = None, end: int | None = None) -> dict:
        """Đọc mã của tệp đã lập chỉ mục (đường dẫn tương đối trong dự án), tối đa 2.000 dòng."""
        return await rt.run(
            "read_code",
            lambda store: read_code_json(
                store,
                rt.root,
                file,
                start,
                end,
                source=SourcePolicy(rt.root, store.last_exclude()),
                sources_dir=rt.src(store),
                redact_documents=True,
            ),
            mark_consulted=False,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def read_file(
        path: str,
        start: int | None = None,
        end: int | None = None,
        view: Literal["content", "outline"] = "content",
        offset: int = 0,
    ) -> dict:
        """Đọc một tệp chữ trong dự án (đường dẫn tương đối, kể cả tệp chưa lập chỉ mục), tối đa 2.000 dòng
        mỗi lần; đường dẫn là thư mục (hoặc ".") thì liệt kê thư mục. Truyền `view="outline"` (hỗ trợ `offset`)
        để đọc dàn ý cấu trúc CST. Bỏ tệp bị loại khỏi AI (.env, khoá, .gitignore, mẫu loại trừ); tài liệu và cấu
        hình đã che secret (`redacted`)."""
        return await rt.run_files(
            "read_file",
            lambda policy: project_files.read_file(rt.root, policy, path, start, end, view=view, offset=offset),
            read_target=path,
        )

    @mcp.tool(annotations=READ_ONLY)
    async def grep(
        pattern: str,
        path: str | None = None,
        include: str | None = None,
        literal: bool = False,
        case_sensitive: bool = True,
        limit: int = 100,
        enclosing: bool = False,
    ) -> dict:
        """Tìm biểu thức chính quy (hoặc chuỗi khi literal=true) trong nội dung tệp của dự án; trả tệp, dòng,
        đoạn dòng khớp. `path` giới hạn thư mục/tệp, `include` lọc tên tệp theo glob (vd `*.py`). `enclosing=true`
        gắn thêm ký hiệu CST nhỏ nhất bao quanh mỗi dòng khớp. Chỉ tìm trong tệp được phép đưa vào AI, trên bản đã che secret."""
        return await rt.run_files("grep", lambda policy: project_files.grep(
            rt.root, policy, pattern, path, include, literal, case_sensitive, limit, enclosing=enclosing))

    @mcp.tool(annotations=READ_ONLY)
    async def glob(pattern: str, path: str | None = None, limit: int = 200) -> dict:
        """Liệt kê tệp khớp mẫu glob (vd `**/*.ts`, `src/*.py`), tính từ `path`. Chỉ trả tệp được phép đưa vào AI."""
        return await rt.run_files("glob", lambda policy: project_files.glob(rt.root, policy, pattern, path, limit))

    @mcp.tool(annotations=READ_ONLY)
    async def inspect_tabular_file(
        path: str,
        format: TabularFormat | None = None,
        table: str | None = None,
        columns: list[str] | None = None,
        offset: int = 0,
        cursor: str | None = None,
        limit: int = DEFAULT_LIMIT,
        sort_by: str | None = None,
        sort_dir: SortDir = "asc",
        filter_column: str | None = None,
        filter_value: str | None = None,
        max_cell_bytes: int = DEFAULT_MAX_CELL_BYTES,
        max_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    ) -> dict:
        """Đọc tệp CSV/TSV phân trang theo RFC 4180 hoặc truy vấn SQLite ngoài chỉ đọc.
        Chặn symlink/trigger, ép `PRAGMA trusted_schema = OFF` và lọc `SourcePolicy`."""
        def body(policy: SourcePolicy) -> dict:
            try:
                return inspect_tabular_file_data(
                    rt.root,
                    path,
                    source=policy,
                    format=format,
                    table=table,
                    columns=columns,
                    offset=offset,
                    cursor=cursor,
                    limit=limit,
                    sort_by=sort_by,
                    sort_dir=sort_dir,
                    filter_column=filter_column,
                    filter_value=filter_value,
                    max_cell_bytes=max_cell_bytes,
                    max_bytes=max_bytes,
                )
            except UnsafeDatabasePathError as exc:
                raise ToolError(str(exc)) from exc

        return await rt.run_files("inspect_tabular_file", body, read_target=path)
