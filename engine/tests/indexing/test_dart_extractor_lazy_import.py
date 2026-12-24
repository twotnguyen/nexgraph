"""Kiểm thử nạp lười `tree_sitter_dart` và chịu lỗi khi chính sách HĐH (vd Windows Application Control) chặn DLL."""
from __future__ import annotations

import builtins
from collections.abc import Iterator
from contextlib import contextmanager
import importlib
import importlib.util
from pathlib import Path
import sys
import threading
from typing import Any

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.dart import extractor as dart_extractor
from nexgraph_engine.indexing.dart.extractor import FileExtraction, extract_dart
from nexgraph_engine.indexing.index import batch_calls, discovery, generic
from nexgraph_engine.interfaces.selftest import run_selftest
from nexgraph_engine.pipeline import legacy_indexer
from nexgraph_engine.pipeline.legacy_indexer import ExtractedFile, Indexer, ProgressEvent
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec

BLOCKED_MSG = (
    "DLL load failed while importing _binding: "
    "An Application Control policy has blocked this file."
)
WINERROR_4551_MSG = "[WinError 4551] An Application Control policy has blocked this file."


class _WinError4551(OSError):
    """Giả lập `OSError` mang thuộc tính `winerror = 4551` trên Windows (kể cả khi thông báo bị bản địa hoá)."""

    winerror = 4551


def _clear_parser_caches() -> None:
    dart_extractor._parser.cache_clear()
    engine_mod = sys.modules.get("graphify.extractors.engine")
    if engine_mod is not None:
        tls = getattr(engine_mod, "_parser_tls", None)
        parsers = getattr(tls, "parsers", None)
        if isinstance(parsers, dict):
            parsers.clear()


@contextmanager
def _block_imports(
    monkeypatch: pytest.MonkeyPatch,
    errors_by_prefix: dict[str, BaseException],
) -> Iterator[None]:
    """Chặn import (cả `builtins.__import__` và `importlib.import_module`) cho các grammar bị chặn DLL."""
    real_import = builtins.__import__
    real_import_module = importlib.import_module

    def _check_blocked(name: str) -> None:
        for prefix, exc in errors_by_prefix.items():
            if name == prefix or name.startswith(prefix + "."):
                raise exc

    def guarded_import(
        name: str,
        globals: Any = None,
        locals: Any = None,
        fromlist: Any = (),
        level: int = 0,
    ) -> Any:
        _check_blocked(name)
        return real_import(name, globals, locals, fromlist, level)

    def guarded_import_module(name: str, package: str | None = None) -> Any:
        resolved = importlib.util.resolve_name(name, package) if name.startswith(".") and package else name
        _check_blocked(resolved)
        return real_import_module(name, package)

    with monkeypatch.context() as mp:
        for prefix in errors_by_prefix:
            for loaded in list(sys.modules):
                if loaded == prefix or loaded.startswith(prefix + "."):
                    mp.delitem(sys.modules, loaded, raising=False)
        _clear_parser_caches()
        mp.setattr(builtins, "__import__", guarded_import)
        mp.setattr(importlib, "import_module", guarded_import_module)
        try:
            yield
        finally:
            _clear_parser_caches()
    _clear_parser_caches()


def test_api_app_imports_when_grammars_dll_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    """Chuỗi import khởi động engine (`interfaces.api.app` → `legacy_indexer` → `dart.extractor`) không sập khi DLL bị chặn."""
    reload_targets = (
        "nexgraph_engine.interfaces.api.app",
        "nexgraph_engine.interfaces.api.routes_changes",
        "nexgraph_engine.pipeline.job_manager",
        "nexgraph_engine.pipeline.legacy_indexer",
        "nexgraph_engine.indexing.dart.extractor",
    )
    saved_parent_attrs: list[tuple[Any, str, Any]] = []
    for mod_name in reload_targets:
        parent_name, _, attr = mod_name.rpartition(".")
        parent_mod = sys.modules.get(parent_name)
        if parent_mod is not None and hasattr(parent_mod, attr):
            saved_parent_attrs.append((parent_mod, attr, getattr(parent_mod, attr)))
        monkeypatch.delitem(sys.modules, mod_name, raising=False)

    blocked = {
        "tree_sitter_dart": ImportError(BLOCKED_MSG),
        "tree_sitter_fortran": ImportError(BLOCKED_MSG),
        "tree_sitter_scala": ImportError(BLOCKED_MSG),
    }
    try:
        with _block_imports(monkeypatch, blocked):
            app_mod = importlib.import_module("nexgraph_engine.interfaces.api.app")
            assert callable(app_mod.create_app)
            assert "tree_sitter_dart" not in sys.modules
    finally:
        for parent_mod, attr, original in saved_parent_attrs:
            setattr(parent_mod, attr, original)


@pytest.mark.parametrize(
    "exc",
    [
        ImportError(BLOCKED_MSG),
        OSError(WINERROR_4551_MSG),
    ],
)
def test_extract_dart_returns_error_without_raising_when_blocked(
    monkeypatch: pytest.MonkeyPatch,
    exc: BaseException,
) -> None:
    with _block_imports(monkeypatch, {"tree_sitter_dart": exc}):
        result = extract_dart("lib/main.dart", b"class App { void run() {} }\n", is_test=False)

    assert isinstance(result, FileExtraction)
    assert result.nodes == []
    assert result.edges == []
    assert len(result.errors) == 1
    kind, detail = result.errors[0]
    assert kind == "extract"
    assert "Không nạp được bộ phân tích Dart" in detail
    assert "Application Control" in detail


@pytest.mark.parametrize(
    "exc",
    [
        ImportError(BLOCKED_MSG),
        OSError(WINERROR_4551_MSG),
    ],
)
def test_discovery_language_of_survives_blocked_extractor(
    monkeypatch: pytest.MonkeyPatch,
    exc: BaseException,
) -> None:
    def broken_get_extractor(*_args: Any, **_kwargs: Any) -> Any:
        raise exc

    monkeypatch.setattr(discovery, "_get_extractor", broken_get_extractor)

    assert discovery.language_of("lib/main.dart") == "dart"
    assert discovery.language_of("src/app.py") == "python"
    assert discovery.language_of("src/Main.scala") == "scala"
    assert discovery.language_of("src/calc.f90") == "fortran"
    assert discovery.language_of("src/mod.ml") == "ocaml"
    assert discovery.language_of("src/init.lisp") == "commonlisp"
    assert discovery.language_of("src/world.dm") == "dm"
    assert discovery.language_of("src/Form1.vb") == "vbnet"
    assert discovery.language_of("README.unknownext") is None


def test_generic_and_batch_calls_survive_blocked_secondary_grammars(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "poly"
    root.mkdir()
    (root / "ok.py").write_text("def greet():\n    return 1\n", encoding="utf-8")
    (root / "calc.f90").write_text("subroutine calc()\n  call helper()\nend subroutine\n", encoding="utf-8")
    (root / "helper.f90").write_text("subroutine helper()\nend subroutine\n", encoding="utf-8")
    (root / "Main.scala").write_text("object Main { def run(): Unit = Util.work() }\n", encoding="utf-8")
    (root / "Util.scala").write_text("object Util { def work(): Unit = () }\n", encoding="utf-8")
    (root / "app.dart").write_text("class App { void start() {} }\n", encoding="utf-8")

    blocked = {
        "tree_sitter_dart": ImportError(BLOCKED_MSG),
        "tree_sitter_fortran": ImportError(BLOCKED_MSG),
        "tree_sitter_scala": ImportError(BLOCKED_MSG),
    }

    with _block_imports(monkeypatch, blocked):
        # 1. discovery + extract_generic trên ngôn ngữ phụ bị chặn trả FileExtraction có lỗi thay vì raise.
        discovered = {f.rel_path: f.language for f in discovery.discover(root)}
        assert discovered["calc.f90"] == "fortran"
        assert discovered["Main.scala"] == "scala"
        assert discovered["app.dart"] == "dart"
        assert discovered["ok.py"] == "python"

        f90_res = generic.extract_generic(root, "calc.f90", "fortran", is_test=False)
        assert f90_res.nodes == []
        assert any(kind == "extract" for kind, _ in f90_res.errors)

        scala_res = generic.extract_generic(root, "Main.scala", "scala", is_test=False)
        assert scala_res.nodes == []
        assert any(kind == "extract" for kind, _ in scala_res.errors)

        # 2. batch_cross_file_calls không sập khi grammar phụ bị chặn.
        assert batch_calls.batch_cross_file_calls(root, ["calc.f90", "helper.f90"], []) == []
        assert batch_calls.batch_cross_file_calls(root, ["Main.scala", "Util.scala"], []) == []

        # 3. Full Indexer hoàn tất, giữ ký hiệu Python và ghi lỗi mức tệp cho Fortran/Scala/Dart.
        store = GraphStore(open_graph_db(tmp_path / "poly.db"))
        store.init_project("poly", has_git=False)
        events: list[ProgressEvent] = []
        result = Indexer(store, root, on_progress=events.append, cancel=threading.Event()).run()

        assert result.state == "hoan_tat"
        assert events[-1].state == "done"
        py_labels = {
            r[0]
            for r in store.conn.execute(
                "SELECT n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = 'ok.py' AND n.loai_nut = 'function'"
            )
        }
        assert "greet" in py_labels

        err_rows = {
            (r[0], r[1])
            for r in store.conn.execute(
                "SELECT t.duong_dan_tuong_doi, l.loai FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            )
        }
        assert {
            ("calc.f90", "extract"),
            ("helper.f90", "extract"),
            ("Main.scala", "extract"),
            ("Util.scala", "extract"),
            ("app.dart", "extract"),
        } <= err_rows


@pytest.mark.parametrize(
    "exc",
    [
        ImportError(BLOCKED_MSG),
        OSError(WINERROR_4551_MSG),
    ],
)
def test_cross_file_calls_and_batch_calls_catch_direct_import_oserror(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: BaseException,
) -> None:
    p1 = tmp_path / "a.scala"
    p2 = tmp_path / "b.scala"
    p1.write_text("object A {}\n", encoding="utf-8")
    p2.write_text("object B {}\n", encoding="utf-8")

    def boom(*_args: Any, **_kwargs: Any) -> Any:
        raise exc

    monkeypatch.setattr(generic, "_get_extractor", boom)
    assert generic._cross_file_calls(p1, tmp_path, {}, []) == ([], {}, {}, {}, {}, None, {})

    monkeypatch.setattr(batch_calls, "extract", boom)
    assert batch_calls.batch_cross_file_calls(tmp_path, ["a.scala", "b.scala"], []) == []


def test_pure_dart_repo_publishes_file_graph_when_dart_blocked(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Zero Dead-End: dự án thuần Dart bị Windows chặn `tree_sitter_dart` vẫn công bố nút file + `loi_phan_tich`."""
    root = tmp_path / "dart_only"
    (root / "lib").mkdir(parents=True)
    (root / "pubspec.yaml").write_text("name: sample_app\n", encoding="utf-8")
    (root / "lib" / "main.dart").write_text("void main() {}\n", encoding="utf-8")
    (root / "lib" / "service.dart").write_text("class AuthService {}\n", encoding="utf-8")

    with _block_imports(monkeypatch, {"tree_sitter_dart": ImportError(BLOCKED_MSG)}):
        store = GraphStore(open_graph_db(tmp_path / "dart.db"))
        store.init_project("dart_only", has_git=False)
        events: list[ProgressEvent] = []
        result = Indexer(store, root, on_progress=events.append, cancel=threading.Event()).run()

    assert result.state == "hoan_tat"
    assert events[-1].state == "done"
    assert events[-1].message and "2 tệp" in events[-1].message

    file_nodes = {
        r[0]
        for r in store.conn.execute(
            "SELECT ten_day_du FROM nut WHERE loai_nut = ?", (NodeKind.FILE.value,)
        )
    }
    assert file_nodes == {"lib/main.dart", "lib/service.dart"}

    contains_count = store.conn.execute(
        "SELECT count(*) FROM canh WHERE loai_canh = ?", (EdgeType.CONTAINS.value,)
    ).fetchone()[0]
    assert contains_count >= 3  # repo -> lib -> main.dart, service.dart

    err_rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet"
        " FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " ORDER BY t.duong_dan_tuong_doi"
    ).fetchall()
    assert len(err_rows) == 2
    assert [r[0] for r in err_rows] == ["lib/main.dart", "lib/service.dart"]
    assert all(r[1] == "extract" and "Không nạp được bộ phân tích Dart" in r[2] for r in err_rows)


def test_indexer_still_fails_when_zero_file_nodes_created(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Nếu 0 nút `file` được tạo trong CSDL và mọi tệp đều lỗi, job vẫn phải thất bại/rollback."""
    root = tmp_path / "broken"
    root.mkdir()
    (root / "a.dart").write_text("void main() {}\n", encoding="utf-8")

    def empty_nodes_extract(_root: Path, f: discovery.DiscoveredFile, **_kw: Any) -> ExtractedFile:
        rec = FileRec(f.rel_path, f.language, f.size, f.mtime, "0" * 64, f.is_test)
        return ExtractedFile(rec, [], [], [], {}, [("extract", "broken parser")])

    monkeypatch.setattr(legacy_indexer, "extract_file", empty_nodes_extract)
    store = GraphStore(open_graph_db(tmp_path / "broken.db"))
    store.init_project("broken", has_git=False)
    events: list[ProgressEvent] = []
    result = Indexer(store, root, on_progress=events.append, cancel=threading.Event()).run()

    assert result.state == "loi"
    assert events[-1].state == "error"


def test_selftest_reports_blocked_grammars(monkeypatch: pytest.MonkeyPatch) -> None:
    """`run_selftest()` phân loại `blocked_grammars` tách bạch với `missing_grammars` và giữ `grammars` hợp lệ."""
    errors = {
        "tree_sitter_dart": ImportError(BLOCKED_MSG),
        "tree_sitter_fortran": ImportError(BLOCKED_MSG),
        "tree_sitter_scala": ImportError(BLOCKED_MSG),
        "tree_sitter_ocaml": _WinError4551("Chính sách kiểm soát ứng dụng đã chặn tệp này"),
        "tree_sitter_dm": ModuleNotFoundError("No module named 'tree_sitter_dm'"),
    }
    with _block_imports(monkeypatch, errors):
        res = run_selftest()

    assert res["ok"] is True
    assert "tree_sitter_python" in res["grammars"]
    expected_blocked = {
        "tree_sitter_dart",
        "tree_sitter_fortran",
        "tree_sitter_scala",
        "tree_sitter_ocaml",
    }
    assert expected_blocked <= set(res["blocked_grammars"])
    assert not (expected_blocked & set(res["grammars"]))
    assert not (expected_blocked & set(res["missing_grammars"]))
    assert "tree_sitter_dm" in res["missing_grammars"]
    assert "tree_sitter_dm" not in res["blocked_grammars"]
