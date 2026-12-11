import importlib
import shutil
import sqlite3
import tempfile
from contextlib import closing
from importlib import resources
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import extract

from nexgraph_engine.core.schema.db import connect_sqlite, load_sql


# Grammar graphify dùng (W2). tree_sitter_vb_dotnet không có wheel cho macOS Intel nên được phép thiếu ở đó.
# Không đóng gói tree_sitter_pascal (AGPL-3.0-only, C-01); Pascal dùng regex fallback trong graphify/extractors/pascal.py.
GRAMMAR_MODULES = tuple(f"tree_sitter_{n}" for n in (
    "bash", "c", "c_sharp", "commonlisp", "cpp", "dart", "dm", "elixir", "embedded_template", "fortran", "go",
    "groovy", "hcl", "java", "javascript", "json", "julia", "kotlin", "language_pack", "lua", "objc", "ocaml",
    "php", "powershell", "python", "ruby", "rust", "scala", "solidity", "sql", "swift", "typescript",
    "vb_dotnet", "verilog", "yaml", "zig")) + ("robot",)


def _is_blocked_grammar_error(exc: BaseException) -> bool:
    """True nếu lỗi nạp grammar do chính sách chặn DLL / Application Control của HĐH (vd WinError 4551)."""
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if getattr(cur, "winerror", None) == 4551:
            return True
        msg = str(cur).lower()
        if "application control" in msg or "dll load failed" in msg or "winerror 4551" in msg:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _grammars() -> tuple[list[str], list[str], list[str]]:
    ok: list[str] = []
    missing: list[str] = []
    blocked: list[str] = []
    for mod in GRAMMAR_MODULES:
        try:
            m = importlib.import_module(mod)
            if mod == "tree_sitter_language_pack":  # bản đóng gói chỉ giữ hai binding này (packaging spec)
                m.get_language("erlang"), m.get_language("r")
            ok.append(mod)
        except Exception as exc:  # ImportError hoặc lỗi nạp thư viện native trong bản đóng gói
            if _is_blocked_grammar_error(exc):
                blocked.append(mod)
            else:
                missing.append(mod)
    return ok, missing, blocked


def run_selftest() -> dict:
    """Extract một file mẫu đóng gói sẵn bằng bộ trích xuất đa ngôn ngữ để kiểm tra bản đóng gói."""
    src = resources.files("nexgraph_engine.interfaces.resources.selftest").joinpath("hello.py")
    with tempfile.TemporaryDirectory(prefix="ng-selftest-") as tmp:
        # Chép ra thư mục tạm vì package có thể nằm trong bản đóng gói chỉ đọc.
        target = Path(tmp) / "hello.py"
        with resources.as_file(src) as p:
            shutil.copyfile(p, target)
        result = extract([target], cache_root=Path(tmp), root=Path(tmp), parallel=False)
    nodes = len(result["nodes"])
    # Kiểm tệp .sql có trong bản đóng gói và SQLite hiểu được schema (FTS5 contentless_delete).
    schema_ok = True
    try:
        with closing(connect_sqlite(":memory:")) as mem:
            mem.executescript(load_sql("graph"))
    except sqlite3.Error:
        schema_ok = False
    grammars, missing, blocked = _grammars()
    return {
        "ok": nodes >= 2 and schema_ok,
        "nodes": nodes,
        "sqlite": sqlite3.sqlite_version,
        "grammars": grammars,
        "missing_grammars": missing,
        "blocked_grammars": blocked,
    }
