"""Hồi quy PR 2A: BUG-01, ENG-11, alias calls, BUG-02/ENG-10, BUG-03, BUG-05, FTS5, entry, gitdiff, to_nx."""
from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.changes.gitdiff import git_changes
from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.analysis.flows.entry import decorators_above, detect_entry_points
from nexgraph_engine.analysis.impact import analyze as impact_mod
from nexgraph_engine.analysis.impact.analyze import analyze, map_to_nodes
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.dart.extractor import extract_dart
from nexgraph_engine.indexing.graphify_import.spans import file_spans
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.indexing.index.generic import extract_generic
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.pipeline.job import choose_index_pipeline
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

readonly_only = pytest.mark.skipif(
    os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
    reason="chmod 555 không chặn được trên Windows/root",
)


def _index_with(api, pid: str, body: dict | None = None, timeout: float = 120.0) -> dict:
    r = api.post(f"/v1/projects/{pid}/index", json=body) if body is not None else api.post(f"/v1/projects/{pid}/index")
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} quá thời gian")


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


# --- BUG-01 & ENG-11 --------------------------------------------------------------------------------

def test_bug01_python_same_file_inheritance_emits_direct_edge(tmp_path):
    _write(tmp_path, "models.py", "class Base:\n    def f(self):\n        return 1\n\nclass Child(Base):\n    def g(self):\n        return 2\n")
    ex = extract_generic(tmp_path, "models.py", "python", is_test=False)
    inh_edges = {(e.source, e.target) for e in ex.edges if e.type == EdgeType.INHERITS}
    assert ("models.py::Child#class", "models.py::Base#class") in inh_edges
    assert not any(r.type == EdgeType.INHERITS for r in ex.refs)


def test_bug01_csharp_same_and_cross_file_inherits_and_implements(tmp_path, index_project):
    _write(tmp_path, "IExternal.cs", "public interface IExternal { void Ping(); }\n")
    _write(
        tmp_path,
        "Service.cs",
        "public interface IRepo { void Save(); }\n"
        "public class Base { public void Run() {} }\n"
        "public class Impl : Base, IRepo, IExternal { public void Save() {} public void Ping() {} }\n",
    )
    ex = extract_generic(tmp_path, "Service.cs", "csharp", is_test=False)
    inh = {(e.source, e.target) for e in ex.edges if e.type == EdgeType.INHERITS}
    impl = {(e.source, e.target) for e in ex.edges if e.type == EdgeType.IMPLEMENTS}
    assert ("Service.cs::Impl#class", "Service.cs::Base#class") in inh
    assert ("Service.cs::Impl#class", "Service.cs::IRepo#class") in impl
    assert any(r.type == EdgeType.IMPLEMENTS and r.name == "IExternal" for r in ex.refs)

    store, _, _ = index_project(tmp_path)
    resolved = {
        (row[0], row[1], row[2])
        for row in store.conn.execute(
            "SELECT a.id_nut, c.loai_canh, b.id_nut FROM canh c"
            " JOIN nut a ON a.ma_nut = c.ma_nut_nguon JOIN nut b ON b.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('INHERITS', 'IMPLEMENTS')"
        )
    }
    assert ("Service.cs::Impl#class", "INHERITS", "Service.cs::Base#class") in resolved
    assert ("Service.cs::Impl#class", "IMPLEMENTS", "Service.cs::IRepo#class") in resolved
    assert ("Service.cs::Impl#class", "IMPLEMENTS", "IExternal.cs::IExternal#class") in resolved


def test_bug01_ts_decorated_method_keeps_scoped_types(tmp_path, index_project):
    _write(tmp_path, "users.ts", "export class UsersService {\n  findUser() { return 1; }\n}\n")
    _write(
        tmp_path,
        "ctrl.ts",
        "import { UsersService } from './users';\n"
        "function Get(_p: string) { return (_t: any, _k: any) => {}; }\n"
        "export class AuthController {\n"
        "  @Get('users')\n"
        "  getUser(svc: UsersService) {\n"
        "    return svc.findUser();\n"
        "  }\n"
        "}\n",
    )
    ex = extract_generic(tmp_path, "ctrl.ts", "typescript", is_test=False)
    assert ex.bindings.get("ctrl.ts::AuthController.getUser#method", {}).get("svc") == "UsersService"

    store, _, _ = index_project(tmp_path)
    calls = {
        (row[0], row[1])
        for row in store.conn.execute(
            "SELECT a.id_nut, b.id_nut FROM canh c"
            " JOIN nut a ON a.ma_nut = c.ma_nut_nguon JOIN nut b ON b.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS'"
        )
    }
    assert ("ctrl.ts::AuthController.getUser#method", "users.ts::UsersService.findUser#method") in calls


def test_eng11_no_ast_cache_stdout_or_stderr_noise(tmp_path, capfd):
    _write(tmp_path, "a.py", "def f():\n    return 1\n")
    extract_generic(tmp_path, "a.py", "python", is_test=False)
    captured = capfd.readouterr()
    assert captured.out == ""
    assert "AST cache:" not in captured.err


@pytest.mark.parametrize("rel", ["src/App.test.jsx", "src/App.spec.jsx", "src/util.test.mts", "src/util.spec.mts"])
def test_eng11_extra_test_suffixes(rel):
    assert is_test_path(rel) is True


def test_eng11_records_parse_errors_for_python_and_ts(tmp_path, index_project):
    _write(tmp_path, "broken.py", "def ok():\n    return 1\n\ndef bad(:\n    pass\n")
    _write(tmp_path, "broken.ts", "export function ok() { return 1; }\nexport function bad( { \n")
    ex_py = extract_generic(tmp_path, "broken.py", "python", is_test=False)
    ex_ts = extract_generic(tmp_path, "broken.ts", "typescript", is_test=False)
    assert ex_py.errors and ex_py.errors[0][0] in ("parse_partial", "parse_unusable")
    assert ex_ts.errors and ex_ts.errors[0][0] in ("parse_partial", "parse_unusable")

    store, _, _ = index_project(tmp_path)
    err_files = {
        row[0]
        for row in store.conn.execute(
            "SELECT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        )
    }
    assert {"broken.py", "broken.ts"} <= err_files


# --- Alias calls (Panel 3) --------------------------------------------------------------------------

def test_alias_import_calls_resolve_python_and_ts(tmp_path, index_project):
    _write(tmp_path, "util.py", "def run():\n    return 1\n\nclass Svc:\n    def ping(self):\n        return 2\n")
    _write(
        tmp_path,
        "app.py",
        "from util import run as run_u, Svc as MySvc\n\n"
        "def caller():\n"
        "    run_u()\n"
        "    MySvc()\n",
    )
    _write(tmp_path, "u.ts", "export function compute() { return 1; }\n")
    _write(tmp_path, "a.ts", "import { compute as compAlias } from './u';\nexport function go() { return compAlias(); }\n")

    store, _, _ = index_project(tmp_path)
    calls = {
        (row[0], row[1])
        for row in store.conn.execute(
            "SELECT a.id_nut, b.id_nut FROM canh c"
            " JOIN nut a ON a.ma_nut = c.ma_nut_nguon JOIN nut b ON b.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS'"
        )
    }
    assert ("app.py::caller#function", "util.py::run#function") in calls
    assert ("app.py::caller#function", "util.py::Svc#class") in calls
    assert ("a.ts::go#function", "u.ts::compute#function") in calls


# --- BUG-02 & ENG-10 --------------------------------------------------------------------------------

def test_eng10_auto_routing_uses_majority_not_single_py_file(tmp_path, monkeypatch):
    """Từ v0.3.1 (2B), đường SQLite thống nhất (`legacy`) là mặc định cho mọi ngôn ngữ;
    `graphify` chỉ kích hoạt khi bật `graphify_compat=True` hoặc `NEXGRAPH_PIPELINE=graphify`.
    """
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    go_repo = tmp_path / "go_repo"
    for i in range(10):
        _write(go_repo, f"pkg/f{i}.go", f"package pkg\nfunc Fn{i}() int {{ return {i} }}\n")
    _write(go_repo, "scripts/deploy.py", "def deploy():\n    return True\n")

    pipeline, reason, compat = choose_index_pipeline(
        go_repo, subdir=None, sources=None, include_docs=False,
        include_media=False, include_images=False, include_config=False,
    )
    assert pipeline == "legacy" and reason is None and compat is False

    pipeline_compat, reason_compat, compat_flag = choose_index_pipeline(
        go_repo, subdir=None, sources=None, include_docs=False,
        include_media=False, include_images=False, include_config=False,
        graphify_compat=True,
    )
    assert pipeline_compat == "graphify" and reason_compat is None and compat_flag is True

    py_repo = tmp_path / "py_repo"
    for i in range(5):
        _write(py_repo, f"src/m{i}.py", f"def fn_{i}():\n    return {i}\n")
    _write(py_repo, "tools/gen.go", "package main\nfunc main() {}\n")
    pipeline_py, _, _ = choose_index_pipeline(
        py_repo, subdir=None, sources=None, include_docs=False,
        include_media=False, include_images=False, include_config=False,
    )
    assert pipeline_py == "legacy"


@readonly_only
def test_bug02_readonly_project_indexes_and_builds_pages_in_app_dir_both_pipelines(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)

    # 1. Kho Python chỉ đọc (đường SQLite thống nhất)
    py_root = tmp_path / "ro_py"
    _write(py_root, "app.py", "def helper():\n    return 1\n\ndef main():\n    return helper()\n")
    py_root.chmod(0o555)

    # 2. Kho Go chỉ đọc (chế độ tương thích Graphify tường minh)
    go_root = tmp_path / "ro_go"
    _write(go_root, "main.go", "package main\nfunc helper() int { return 1 }\nfunc main() { _ = helper() }\n")
    go_root.chmod(0o555)

    try:
        for root, expected_pipeline in ((py_root, "legacy"), (go_root, "graphify")):
            if expected_pipeline == "graphify":
                monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
            else:
                monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
            opened = api.open(root)
            assert opened["storage"] == "app_dir", opened
            pid = opened["project_id"]
            job = _index_with(api, pid)
            assert job["state"] == "done", job
            assert job["result"]["pipeline"] == expected_pipeline, job["result"]
            assert not (root / ".nexgraph").exists()

            info = api.app.state.services.registry.get(pid)
            assert info is not None
            app_out = info.graph_db.parent
            assert (app_out / "graph.json").is_file()
            assert (app_out / "graph.html").is_file()
            assert (app_out / "GRAPH_TREE.html").is_file()
            assert list(app_out.glob("*-callflow.html"))

            stats = api.get(f"/v1/projects/{pid}/stats").json()
            assert stats["stale"] is False and not stats.get("pipeline_mismatch"), stats
    finally:
        py_root.chmod(0o755)
        go_root.chmod(0o755)


def test_eng10_spans_support_go_rust_java_c_cpp_csharp(tmp_path):
    samples = {
        "main.go": (
            "package main\n"
            "type Service struct {\n    x int\n}\n"
            "func (s *Service) Start(a int) error {\n    return nil\n}\n"
            "func helper() int {\n    return 1\n}\n",
            {"Service": ("class", 2, 4), "Start": ("method", 5, 7), "helper": ("function", 8, 10)},
        ),
        "lib.rs": (
            "pub struct Graph {\n    n: u32,\n}\n"
            "impl Graph {\n    pub fn add(&mut self, x: u32) {\n        self.n += x;\n    }\n}\n"
            "pub fn top_fn(a: i32) -> i32 {\n    a + 1\n}\n",
            {"Graph": ("class", 1, 3), "add": ("method", 5, 7), "top_fn": ("function", 9, 11)},
        ),
        "Service.java": (
            "public class Service {\n"
            "    public Service() {\n    }\n"
            "    public void save(int x) {\n        int y = x;\n    }\n"
            "}\n",
            {"Service": ("class", 1, 7), "save": ("method", 4, 6)},
        ),
        "math.c": (
            "struct Point {\n    int x;\n};\n"
            "static int add(int a, int b) {\n    return a + b;\n}\n",
            {"Point": ("class", 1, 3), "add": ("function", 4, 6)},
        ),
        "engine.cpp": (
            "class Engine {\npublic:\n    int run(int x) {\n        return x;\n    }\n};\n"
            "void helper() {\n}\n",
            {"Engine": ("class", 1, 6), "run": ("method", 3, 5), "helper": ("function", 7, 8)},
        ),
        "Svc.cs": (
            "public class Svc {\n"
            "    public void Save(int n) {\n        var x = n;\n    }\n"
            "}\n",
            {"Svc": ("class", 1, 5), "Save": ("method", 2, 4)},
        ),
    }
    for filename, (content, expected) in samples.items():
        path = tmp_path / filename
        path.write_text(content, encoding="utf-8")
        spans = file_spans(path)
        assert spans is not None, filename
        by_name = {(s.name, s.kind): s for s in spans}
        for name, (kind, start, end) in expected.items():
            sp = by_name.get((name, kind))
            assert sp is not None, (filename, name, kind, spans)
            assert (sp.start, sp.end) == (start, end), (filename, sp)
            assert name in sp.signature and sp.signature, (filename, sp)


# --- BUG-03 -----------------------------------------------------------------------------------------

def test_bug03_dart_three_same_name_declarations_same_line_unique_ids(tmp_path):
    src = b"void dup() {} void dup() {} void dup() {}\n"
    ex = extract_dart("lib/dup.dart", src, is_test=False)
    ids = [n.id for n in ex.nodes]
    assert len(ids) == 3 and len(set(ids)) == 3

    test_src = b"void main() { test('same', () {}); test('same', () {}); test('same', () {}); }\n"
    ex_test = extract_dart("test/dup_test.dart", test_src, is_test=True)
    test_ids = [n.id for n in ex_test.nodes if n.kind == NodeKind.TEST]
    assert len(test_ids) == 3 and len(set(test_ids)) == 3

    # Nạp thẳng vào SQLite không lỗi UNIQUE constraint failed.
    _write(tmp_path, "lib/dup.dart", src.decode())
    store = GraphStore(open_graph_db(tmp_path / "g.db"))
    try:
        store.init_project("p", has_git=False)
        res = Indexer(store, tmp_path, on_progress=lambda e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
    finally:
        store.conn.close()


# --- BUG-05 -----------------------------------------------------------------------------------------

def test_bug05_deleted_file_and_null_line_end_and_indirect_ts_tested_by(tmp_path):
    conn = open_graph_db(tmp_path / "g.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("src/users.service.ts", "typescript", 1, 1, "a" * 64))
        s.add_file(run, FileRec("src/auth.service.ts", "typescript", 1, 1, "b" * 64))
        s.add_file(run, FileRec("src/auth.service.spec.ts", "typescript", 1, 1, "c" * 64, is_test=True))
        s.add_nodes([
            Node("src/users.service.ts#file", NodeKind.FILE, "users.service.ts", "src/users.service.ts", file="src/users.service.ts"),
            Node("src/users.service.ts::UsersService#class", NodeKind.CLASS, "UsersService", "UsersService",
                 file="src/users.service.ts", line_start=1, line_end=10),
            Node("src/users.service.ts::UsersService.getUser#method", NodeKind.METHOD, "getUser", "UsersService.getUser",
                 file="src/users.service.ts", line_start=2, line_end=6),
            Node("src/users.service.ts::USERS_KEY#variable", NodeKind.VARIABLE, "USERS_KEY", "USERS_KEY",
                 file="src/users.service.ts", line_start=8, line_end=None),
            Node("src/auth.service.ts#file", NodeKind.FILE, "auth.service.ts", "src/auth.service.ts", file="src/auth.service.ts"),
            Node("src/auth.service.ts::AuthService#class", NodeKind.CLASS, "AuthService", "AuthService",
                 file="src/auth.service.ts", line_start=1, line_end=10),
            Node("src/auth.service.ts::AuthService.signIn#method", NodeKind.METHOD, "signIn", "AuthService.signIn",
                 file="src/auth.service.ts", line_start=2, line_end=8),
            Node("src/auth.service.spec.ts#file", NodeKind.FILE, "auth.service.spec.ts", "src/auth.service.spec.ts",
                 file="src/auth.service.spec.ts", is_test=True),
        ])
        s.add_edges([
            Edge("src/users.service.ts#file", "src/users.service.ts::UsersService#class", EdgeType.DEFINES, origin=Origin.AST),
            Edge("src/users.service.ts::UsersService#class", "src/users.service.ts::UsersService.getUser#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("src/auth.service.ts#file", "src/auth.service.ts::AuthService#class", EdgeType.DEFINES, origin=Origin.AST),
            Edge("src/auth.service.ts::AuthService#class", "src/auth.service.ts::AuthService.signIn#method", EdgeType.DEFINES, origin=Origin.AST),
            Edge("src/auth.service.ts::AuthService.signIn#method", "src/users.service.ts::UsersService.getUser#method",
                 EdgeType.CALLS, confidence=Confidence.INFERRED, confidence_score=0.9, origin=Origin.RESOLVER, line=4),
            Edge("src/auth.service.spec.ts#file", "src/auth.service.ts#file",
                 EdgeType.IMPORTS, confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=1),
        ])
        derive_tested_by(s)

        # 1. Xoá tệp vẫn tính đủ caller và test bị ảnh hưởng.
        del_cs = ChangeSet("git_head", "a" * 40, [FileChange("src/users.service.ts", "D", None, None)])
        del_rep = analyze(conn, del_cs)
        assert "src/users.service.ts::UsersService.getUser#method" in {n.id for n in del_rep.changed_nodes}
        assert "src/auth.service.ts::AuthService.signIn#method" in {i.node.id for i in del_rep.impacted}
        assert [t.id for t in del_rep.tests] == ["src/auth.service.spec.ts#file"]

        # 2. dong_ket_thuc IS NULL không gây TypeError khi lọc theo khoảng dòng.
        null_end_cs = ChangeSet("git_head", "a" * 40, [FileChange("src/users.service.ts", "M", None, [(8, 8)])])
        mapped = map_to_nodes(conn, null_end_cs)
        assert "src/users.service.ts::USERS_KEY#variable" in {n.id for n in mapped}

        # 3. Indirect 2-hop TESTED_BY qua caller (method -> class -> file -> *.spec.ts).
        indirect_tests = impact_mod.tests_for(conn, "src/users.service.ts::UsersService.getUser#method")
        assert [t.id for t in indirect_tests] == ["src/auth.service.spec.ts#file"]
        mod_cs = ChangeSet("git_head", "a" * 40, [FileChange("src/users.service.ts", "M", None, [(3, 3)])])
        mod_rep = analyze(conn, mod_cs)
        assert [t.id for t in mod_rep.tests] == ["src/auth.service.spec.ts#file"]
        assert mod_rep.test_gaps == []
    finally:
        conn.close()


# --- entry.py ---------------------------------------------------------------------------------------

def test_entry_multiline_decorator_and_excludes_mock_patch(tmp_path, index_project):
    lines = [
        "@router.post(",
        '    "/auth/login",',
        "    status_code=200,  # ok :)",
        ")",
        "def login():",
    ]
    decs = decorators_above(lines, 5)
    assert len(decs) == 1 and decs[0].startswith("@router.post(") and '"/auth/login"' in decs[0]

    _write(
        tmp_path,
        "app.py",
        "from unittest import mock\n"
        "from unittest.mock import patch\n\n"
        "def helper():\n"
        "    return 1\n\n"
        "@router.post(\n"
        '    "/items",\n'
        "    status_code=201,\n"
        ")\n"
        "def create_item():\n"
        "    return helper()\n\n"
        '@mock.patch("os.getcwd")\n'
        "def patched_fn():\n"
        "    return helper()\n\n"
        '@patch("os.getcwd")\n'
        "def bare_patch_fn():\n"
        "    return helper()\n\n"
        '@app.patch("/items/1")\n'
        "def update_item():\n"
        "    return helper()\n",
    )
    store, _, _ = index_project(tmp_path)
    eps = {e.node_id: e.kind for e in detect_entry_points(store.conn, tmp_path)}
    assert eps["app.py::create_item#function"] == "route"
    assert eps["app.py::update_item#function"] == "route"
    assert eps["app.py::patched_fn#function"] != "route"
    assert eps["app.py::bare_patch_fn#function"] != "route"


# --- gitdiff.py -------------------------------------------------------------------------------------

@pytest.mark.skipif(shutil.which("git") is None, reason="cần git trong PATH")
def test_gitdiff_handles_noprefix_and_monorepo_subdir(tmp_path):
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}

    def git(cwd: Path, *args: str) -> None:
        out = subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", *args],
            cwd=cwd, env=env, capture_output=True, text=True,
        )
        assert out.returncode == 0, out.stderr

    repo = tmp_path / "mono"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "diff.noprefix", "true")
    _write(repo, "apps/api/service.py", "def a():\n    return 1\n\ndef b():\n    return 2\n")
    _write(repo, "apps/web/page.py", "def render():\n    return 1\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "init")

    _write(repo, "apps/api/service.py", "def a():\n    return 1\n\ndef b():\n    return 99\n")
    _write(repo, "apps/web/page.py", "def render():\n    return 2\n")
    cs_root = git_changes(repo)
    assert cs_root is not None and cs_root.base == "git_head"
    by_p = {f.path: f for f in cs_root.files}
    assert by_p["apps/api/service.py"].ranges == [(5, 5)]
    assert by_p["apps/web/page.py"].ranges == [(2, 2)]

    cs_sub = git_changes(repo, subdir="apps/api")
    assert cs_sub is not None and cs_sub.base == "git_head"
    assert [f.path for f in cs_sub.files] == ["apps/api/service.py"]
    assert cs_sub.files[0].ranges == [(5, 5)]


# --- to_nx.py (_src/_tgt direction for surprising_connections) --------------------------------------

def test_to_nx_preserves_src_tgt_for_surprising_connections(tmp_path):
    conn = open_graph_db(tmp_path / "g.db")
    try:
        s = GraphStore(conn)
        s.init_project("demo", has_git=False)
        run = s.begin_run()
        s.add_file(run, FileRec("a.py", "python", 1, 1, "a" * 64))
        s.add_file(run, FileRec("b.py", "python", 1, 1, "b" * 64))
        s.add_nodes([
            Node("a.py::z_caller#function", NodeKind.FUNCTION, "z_caller", "z_caller", file="a.py", line_start=1, line_end=3),
            Node("b.py::a_callee#function", NodeKind.FUNCTION, "a_callee", "a_callee", file="b.py", line_start=1, line_end=3),
        ])
        s.add_edges([
            Edge("a.py::z_caller#function", "b.py::a_callee#function", EdgeType.CALLS,
                 confidence=Confidence.INFERRED, confidence_score=0.8, origin=Origin.RESOLVER, line=2),
        ])
        bg = build_nx(s, Scope(limit=100))
        data = bg.G.get_edge_data("a.py::z_caller#function", "b.py::a_callee#function")
        assert data is not None
        assert data["_src"] == "a.py::z_caller#function"
        assert data["_tgt"] == "b.py::a_callee#function"
    finally:
        conn.close()
