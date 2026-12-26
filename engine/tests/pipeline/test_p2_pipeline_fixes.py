"""Kiểm thử hồi quy toàn diện cho các bản vá Pha 2 E2 (bảo mật H-04, hiệu năng, parity, resolver, manifests, FTS5)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.paths import UnsafeProjectPathError, is_reparse_or_symlink, resolve_contained_path
from nexgraph_engine.core.schema.db import (
    UnsafeDatabasePathError,
    ensure_safe_nexgraph_path,
    open_graph_db,
    validate_db_path,
)
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.core.subprocesses import safe_git_env
from nexgraph_engine.indexing.graphify_import.mapping import NEEDS_EVIDENCE, normalise_rel_path, parse_location
from nexgraph_engine.indexing.index.batch_calls import batch_cross_file_calls
from nexgraph_engine.indexing.index.discovery import discover, is_test_path, language_of
from nexgraph_engine.indexing.index.generic import (
    _alias_passed_params,
    _cache_root,
    _silence_vendor_io,
    extract_generic,
    reset_cache_root,
)
from nexgraph_engine.indexing.index.resolver import resolve_references
from nexgraph_engine.indexing.index.spans import bytes_spans
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.indexing.runtime_trace.importer import _resolve_trace_path
from nexgraph_engine.indexing.sources.manifests import scan_manifests
from nexgraph_engine.pipeline.incremental import compute_file_row_digest, snapshot_db_row_digests
from nexgraph_engine.pipeline.job import publish_pipeline_artifacts
from nexgraph_engine.pipeline.job_manager import JobManager
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.pipeline.runner import child_env, clean_env
from nexgraph_engine.storage.store.db_store import DbEnumRecord, DbStore
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node, UnresolvedRef
from nexgraph_engine.storage.store.search import build_match_query, search


def _write(root: Path, rel: str, content: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _make_link_or_junction(link: Path, target: Path) -> bool:
    """Tạo NTFS directory junction trên Windows (không cần Admin/Dev Mode) hoặc symlink trên POSIX."""
    if sys.platform == "win32":
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            text=True,
            check=False,
        )
        return proc.returncode == 0
    try:
        os.symlink(target, link, target_is_directory=True)
        return True
    except (OSError, NotImplementedError):
        return False


# ---------------------------------------------------------------------------
# 1. H-04: Bảo mật NTFS directory junction / reparse point trên Windows
# ---------------------------------------------------------------------------
def test_h04_ntfs_junction_rejected_across_db_paths_and_trace(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.json").write_text('{"calls": []}\n', encoding="utf-8")

    repo = tmp_path / "repo"
    repo.mkdir()
    nx_link = repo / ".nexgraph"
    if not _make_link_or_junction(nx_link, outside):
        pytest.skip("Không tạo được junction/symlink trên môi trường này")

    assert is_reparse_or_symlink(nx_link) is True
    with pytest.raises(UnsafeDatabasePathError):
        ensure_safe_nexgraph_path(repo, "graph.db")
    with pytest.raises(UnsafeDatabasePathError):
        validate_db_path(nx_link / "graph.db")

    sub_link = repo / "linked_sub"
    assert _make_link_or_junction(sub_link, outside)
    with pytest.raises(UnsafeProjectPathError):
        resolve_contained_path(repo, "linked_sub/secret.json")
    with pytest.raises(ValueError, match="symlink|junction|ngoài"):
        _resolve_trace_path(repo, "linked_sub/secret.json")


# ---------------------------------------------------------------------------
# 2. Runner env & subprocess hardening
# ---------------------------------------------------------------------------
def test_runner_child_env_disables_graphify_auto_refresh_and_cleans_python_env(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("PYTHONPATH", "/evil/path")
    monkeypatch.setenv("PYTHONHOME", "/evil/home")
    monkeypatch.setenv("NEXGRAPH_TOKEN", "secret-tok")

    cleaned = clean_env()
    assert not any(k.upper() in ("PYTHONPATH", "PYTHONHOME") for k in cleaned)

    env = child_env(tmp_path / ".nexgraph")
    assert env["GRAPHIFY_NO_AUTO_REFRESH"] == "1"
    assert env["GRAPHIFY_NO_TIPS"] == "1"
    assert env["GRAPHIFY_NO_CTA"] == "1"

    git_env = safe_git_env(base={"nexgraph_token": "leak", "PATH": "/bin"})
    if os.name == "nt":
        assert "nexgraph_token" not in git_env


# ---------------------------------------------------------------------------
# 3. Thread-safe _silence_vendor_io & reset_cache_root + generic.py perf/features
# ---------------------------------------------------------------------------
def test_silence_vendor_io_is_thread_safe_and_cache_rotation_does_not_nuke_live_dir():
    orig_out, orig_err = sys.stdout, sys.stderr
    errors: list[BaseException] = []

    def worker(idx: int) -> None:
        try:
            for _ in range(5):
                with _silence_vendor_io() as (out_buf, err_buf):
                    print(f"quiet-{idx}")
                    print(f"err-{idx}", file=sys.stderr)
                    assert f"quiet-{idx}" in out_buf.getvalue()
                    assert f"err-{idx}" in err_buf.getvalue()
                cdir = _cache_root()
                assert cdir.is_dir()
                if idx % 2 == 0:
                    reset_cache_root()
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
    assert errors == []
    # Stream vẫn ghi bình thường sau khi mọi thread thoát (không trỏ vào StringIO đã đóng).
    sys.stdout.write("")
    sys.stderr.write("")
    assert orig_out is not None and orig_err is not None


def test_alias_passed_params_early_return_and_large_python_file_fast(tmp_path: Path):
    import ast

    tree = ast.parse("x = 1\n" * 100)
    assert _alias_passed_params(tree, {}) == set()

    _write(tmp_path, "heavy.py", "# heavy\n" + ("x = 1\n" * 8_000))
    t0 = time.perf_counter()
    res = extract_generic(tmp_path, "heavy.py", "python", is_test=False)
    elapsed = time.perf_counter() - t0
    assert res.errors == []
    assert elapsed < 15.0, f"extract_generic quá chậm: {elapsed:.2f}s"


def test_generic_extracts_react_memo_forwardref_object_methods_and_modern_ts_without_false_errors(tmp_path: Path):
    _write(
        tmp_path,
        "src/FileNode.tsx",
        "import React, { memo, forwardRef } from 'react';\n"
        "export const FileNode = memo(({ title }: { title: string }) => {\n"
        "  return <span>A & B {title}</span>;\n"
        "});\n"
        "export const ForwardBox = forwardRef<HTMLDivElement, { id: string }>((props, ref) => {\n"
        "  return <div ref={ref}>{props.id}</div>;\n"
        "});\n",
    )
    res_tsx = extract_generic(tmp_path, "src/FileNode.tsx", "typescript", is_test=False)
    names = {n.label for n in res_tsx.nodes}
    assert "FileNode" in names
    assert "ForwardBox" in names
    assert not any(kind in ("parse_partial", "parse_unusable") for kind, _ in res_tsx.errors)

    _write(
        tmp_path,
        "src/api.ts",
        "export type * from './types';\n"
        "type Mod = typeof import('./types');\n"
        "interface Box<in A, out E> { read(x: A): E; }\n"
        "const raw = String.raw`\\u1234`;\n"
        "const ratio = true?.7:0;\n"
        "export const apiClient = {\n"
        "  getUsers: () => fetch('/api/users'),\n"
        "  createUser: async (body: unknown) => fetch('/api/users', { method: 'POST' }),\n"
        "};\n",
    )
    res_ts = extract_generic(tmp_path, "src/api.ts", "typescript", is_test=False)
    ts_names = {n.label for n in res_ts.nodes}
    assert "getUsers" in ts_names
    assert "createUser" in ts_names
    assert not any(kind in ("parse_partial", "parse_unusable") for kind, _ in res_ts.errors)


def test_python_spans_preserve_decorators_and_do_not_swallow_body_comments():
    code = (
        "@property\n"
        "@field_validator('email')\n"
        "def validate_email(self, v: str) -> str:\n"
        "    # comment trong thân không được chui vào chữ ký\n"
        "    return v.strip()\n"
    ).encode()
    spans = bytes_spans(code, "model.py")
    assert spans is not None and len(spans) == 1
    sp = spans[0]
    assert sp.name == "validate_email"
    assert "@property" in sp.signature
    assert "@field_validator" in sp.signature
    assert "comment trong thân" not in sp.signature


def test_batch_calls_skips_oversized_files(tmp_path: Path):
    big = _write(tmp_path, "a.c", "void f() {}\n" + ("/* pad */\n" * 60_000))
    _write(tmp_path, "b.c", "void g() { f(); }\n")
    assert big.stat().st_size > 512_000
    edges = batch_cross_file_calls(tmp_path, ["a.c", "b.c"], [], max_file_bytes=512_000)
    assert edges == []


# ---------------------------------------------------------------------------
# 4. Resolver: language isolation, test isolation, builtins, PEP 517, Rust, Go, Scala, heritage
# ---------------------------------------------------------------------------
def test_resolver_blocks_cross_lang_test_and_builtin_hijacks_and_walks_heritage(tmp_path: Path):
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("res_test", has_git=False)
        run_id = store.begin_run()

        files = [
            FileRec("src/app.py", "python", 100, 1, "a" * 64, False),
            FileRec("src/web.ts", "typescript", 100, 1, "b" * 64, False),
            FileRec("src/sub.ts", "typescript", 100, 1, "c" * 64, False),
            FileRec("src/base.ts", "typescript", 100, 1, "d" * 64, False),
            FileRec("tests/mock.test.ts", "typescript", 100, 1, "e" * 64, True),
            FileRec("crates/core/src/util.rs", "rust", 100, 1, "f" * 64, False),
            FileRec("src/mypkg/sub/__init__.py", "python", 100, 1, "1" * 64, False),
            FileRec("crates/core/src/lib.rs", "rust", 100, 1, "2" * 64, False),
            FileRec("crates/core/src/helper.rs", "rust", 100, 1, "3" * 64, False),
            FileRec("internal/auth/auth.go", "go", 100, 1, "4" * 64, False),
            FileRec("cmd/app/main.go", "go", 100, 1, "5" * 64, False),
            FileRec("src/main/scala/io/demo/Ast.scala", "scala", 100, 1, "6" * 64, False),
            FileRec("src/main/scala/io/demo/App.scala", "scala", 100, 1, "7" * 64, False),
        ]
        for rec in files:
            store.add_file(run_id, rec)
            store.add_nodes([Node(id=file_node_id(rec.rel_path), kind=NodeKind.FILE, label=rec.rel_path.rsplit("/", 1)[-1],
                                  qualified_name=rec.rel_path, file=rec.rel_path, is_test=rec.is_test)])

        py_fn = node_id("src/app.py", "run_py", NodeKind.FUNCTION)
        ts_fn = node_id("src/web.ts", "run_ts", NodeKind.FUNCTION)
        test_list = node_id("tests/mock.test.ts", "list", NodeKind.FUNCTION)
        test_helper = node_id("tests/mock.test.ts", "secretTestHelper", NodeKind.FUNCTION)
        rust_patch = node_id("crates/core/src/util.rs", "patch", NodeKind.FUNCTION)
        ts_math = node_id("tests/mock.test.ts", "Math", NodeKind.CLASS)
        base_cls = node_id("src/base.ts", "BaseSvc", NodeKind.CLASS)
        base_m = node_id("src/base.ts", "BaseSvc.ping", NodeKind.METHOD)
        sub_cls = node_id("src/sub.ts", "SubSvc", NodeKind.CLASS)
        sub_m = node_id("src/sub.ts", "SubSvc.work", NodeKind.METHOD)

        store.add_nodes([
            Node(id=py_fn, kind=NodeKind.FUNCTION, label="run_py", qualified_name="run_py", file="src/app.py", line_start=1, line_end=10),
            Node(id=ts_fn, kind=NodeKind.FUNCTION, label="run_ts", qualified_name="run_ts", file="src/web.ts", line_start=1, line_end=10),
            Node(id=test_list, kind=NodeKind.FUNCTION, label="list", qualified_name="list", file="tests/mock.test.ts", line_start=1, line_end=5, is_test=True),
            Node(id=test_helper, kind=NodeKind.FUNCTION, label="secretTestHelper", qualified_name="secretTestHelper", file="tests/mock.test.ts", line_start=6, line_end=10, is_test=True),
            Node(id=rust_patch, kind=NodeKind.FUNCTION, label="patch", qualified_name="patch", file="crates/core/src/util.rs", line_start=1, line_end=5),
            Node(id=ts_math, kind=NodeKind.CLASS, label="Math", qualified_name="Math", file="tests/mock.test.ts", line_start=11, line_end=15, is_test=True),
            Node(id=base_cls, kind=NodeKind.CLASS, label="BaseSvc", qualified_name="BaseSvc", file="src/base.ts", line_start=1, line_end=10),
            Node(id=base_m, kind=NodeKind.METHOD, label="ping", qualified_name="BaseSvc.ping", file="src/base.ts", line_start=2, line_end=8),
            Node(id=sub_cls, kind=NodeKind.CLASS, label="SubSvc", qualified_name="SubSvc", file="src/sub.ts", line_start=1, line_end=10),
            Node(id=sub_m, kind=NodeKind.METHOD, label="work", qualified_name="SubSvc.work", file="src/sub.ts", line_start=2, line_end=8),
        ])
        store.add_edges([
            Edge(source=sub_cls, target=base_cls, type=EdgeType.INHERITS, line=1),
        ])
        store.add_unresolved([
            # Phải bị CHẶN:
            UnresolvedRef(source=py_fn, name="list", type=EdgeType.CALLS, line=2, col=0),
            UnresolvedRef(source=py_fn, name="patch", type=EdgeType.CALLS, line=3, col=0),
            UnresolvedRef(source=ts_fn, name="secretTestHelper", type=EdgeType.CALLS, line=2, col=0),
            UnresolvedRef(source=ts_fn, name="Math.max", type=EdgeType.CALLS, line=3, col=0),
            # Phải PHÂN GIẢI ĐƯỢC:
            UnresolvedRef(source=sub_m, name="this.ping", type=EdgeType.CALLS, line=4, col=0),
            UnresolvedRef(source=file_node_id("src/app.py"), name="mypkg_sub", type=EdgeType.IMPORTS, line=1, col=0),
            UnresolvedRef(source=file_node_id("crates/core/src/lib.rs"), name="crate::helper::run", type=EdgeType.IMPORTS, line=1, col=0),
            UnresolvedRef(source=file_node_id("cmd/app/main.go"), name="go_pkg_internal_auth", type=EdgeType.IMPORTS, line=1, col=0),
            UnresolvedRef(source=file_node_id("src/main/scala/io/demo/App.scala"), name="io.demo.Ast", type=EdgeType.IMPORTS, line=1, col=0),
        ])

        resolve_references(store, package_name=None)
        edges = {
            (r[0], r[1], r[2])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.loai_canh FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            )
        }
        # Không bị cướp xuyên ngôn ngữ / test / builtin:
        assert (py_fn, test_list, "CALLS") not in edges
        assert (py_fn, rust_patch, "CALLS") not in edges
        assert (ts_fn, test_helper, "CALLS") not in edges
        assert (ts_fn, ts_math, "CALLS") not in edges
        # Kế thừa + PEP 517 + Rust + Go + Scala đều nối đúng:
        assert (sub_m, base_m, "CALLS") in edges
        assert (file_node_id("src/app.py"), file_node_id("src/mypkg/sub/__init__.py"), "IMPORTS") in edges
        assert (file_node_id("crates/core/src/lib.rs"), file_node_id("crates/core/src/helper.rs"), "IMPORTS") in edges
        assert (file_node_id("cmd/app/main.go"), file_node_id("internal/auth/auth.go"), "IMPORTS") in edges
        assert (file_node_id("src/main/scala/io/demo/App.scala"), file_node_id("src/main/scala/io/demo/Ast.scala"), "IMPORTS") in edges
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 5. Discovery, nested .gitignore negation, is_test_path, .inc, manifests
# ---------------------------------------------------------------------------
def test_discovery_excludes_nested_negation_test_paths_and_inc(tmp_path: Path):
    _write(tmp_path, "target/debug/out.rs", "fn junk() {}\n")
    _write(tmp_path, "coverage/lcov.js", "export const x = 1;\n")
    _write(tmp_path, "vendored/parser.c", "void p() {}\n")
    _write(tmp_path, "src/build/builder.ts", "export function build() { return 1; }\n")
    _write(tmp_path, "src/dist/distance.ts", "export function dist() { return 1; }\n")
    _write(tmp_path, ".gitignore", "*.tmp.ts\n")
    _write(tmp_path, "pkg/.gitignore", "!keep.tmp.ts\n")
    _write(tmp_path, "pkg/drop.tmp.ts", "export const a = 1;\n")
    _write(tmp_path, "pkg/keep.tmp.ts", "export const b = 2;\n")
    _write(tmp_path, "csrc/main.c", "#include \"defs.inc\"\nint main() { return 0; }\n")
    _write(tmp_path, "csrc/defs.inc", "#define MAGIC 42\n")
    _write(tmp_path, "pas/unit1.pas", "unit Unit1;\ninterface\nimplementation\nend.\n")
    _write(tmp_path, "pas/opts.inc", "{$MODE OBJFPC}\n")

    found = {f.rel_path: f for f in discover(tmp_path)}
    assert "target/debug/out.rs" not in found
    assert "coverage/lcov.js" not in found
    assert "vendored/parser.c" not in found
    assert "src/build/builder.ts" in found
    assert "src/dist/distance.ts" in found
    assert "pkg/drop.tmp.ts" not in found
    assert "pkg/keep.tmp.ts" in found
    assert language_of("csrc/defs.inc", tmp_path) == "c"
    assert language_of("pas/opts.inc", tmp_path) == "pascal"

    for tp in (
        "test-auth.py",
        "pkg/test-router.ts",
        "pkg/test.js",
        "web/app.test.mjs",
        "crates/editor/src/tests.rs",
        "crates/editor/src/editor_tests.rs",
        "snapshots/input/a.ts",
        "eval/bench.py",
        "conformance/case.ts",
        "fixtures/sample.py",
        "ui/Button.stories.tsx",
        "Tests/UnitTests.cs",
    ):
        assert is_test_path(tp) is True, tp


def test_manifests_depth_6_skips_fixtures_and_parses_bun_yarn_sbt_bazel_catalog_pnpm_pep621(tmp_path: Path):
    _write(
        tmp_path,
        "package.json",
        json.dumps({
            "name": "mono",
            "workspaces": {
                "packages": ["packages/*"],
                "catalog": {"zod": "^3.23.0"},
            },
            "dependencies": {"zod": "catalog:", "ajv": "^8.17.0"},
        }),
    )
    _write(
        tmp_path,
        "pnpm-lock.yaml",
        "lockfileVersion: '9.0'\n"
        "importers:\n"
        "  '.':\n"
        "    dependencies:\n"
        "      ajv:\n"
        "        specifier: ^8.17.0\n"
        "        version: 8.17.1\n"
        "packages:\n"
        "  ajv@6.12.6:\n"
        "    license: MIT\n"
        "  ajv@8.17.1:\n"
        "    license: MIT\n",
    )
    _write(
        tmp_path,
        "a/b/c/d/e/package.json",
        json.dumps({"name": "deep-pkg", "dependencies": {"zod": "catalog:"}}),
    )
    _write(
        tmp_path,
        "a/b/c/d/e/bun.lock",
        '{\n  // bun jsonc\n  "packages": {\n    "zod": ["zod@3.23.8",], \n  },\n}\n',
    )
    _write(tmp_path, "sub/yarn/package.json", json.dumps({"name": "ypkg", "dependencies": {"lodash": "^4.17.0"}}))
    _write(tmp_path, "sub/yarn/yarn.lock", 'lodash@^4.17.0:\n  version "4.17.21"\n')
    _write(tmp_path, "scala/build.sbt", 'name := "demo"\nversion := "1.0"\nlibraryDependencies += "org.typelevel" %% "cats-core" % "2.12.0"\n')
    _write(tmp_path, "bazel/MODULE.bazel", 'module(name = "my_mod", version = "0.2.0")\nbazel_dep(name = "rules_cc", version = "0.0.10")\n')
    _write(tmp_path, "py/LICENSE", "MIT License\nPermission is hereby granted...")
    _write(tmp_path, "py/pyproject.toml", '[project]\nname = "pypkg"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\n')
    # Fixture manifest phải bị bỏ qua:
    _write(tmp_path, "tests/fixtures/bad/package.json", json.dumps({"name": "fixture-leak"}))

    res = scan_manifests(tmp_path)
    m_paths = {m.path for m in res.manifests}
    assert "a/b/c/d/e/package.json" in m_paths
    assert "scala/build.sbt" in m_paths
    assert "bazel/MODULE.bazel" in m_paths
    assert "tests/fixtures/bad/package.json" not in m_paths

    py_m = next(m for m in res.manifests if m.path == "py/pyproject.toml")
    assert py_m.license == "MIT"

    root_ajv = next(d for d in res.dependencies if d.manifest_file == "package.json" and d.name == "ajv")
    assert root_ajv.resolved_version == "8.17.1"
    root_zod = next(d for d in res.dependencies if d.manifest_file == "package.json" and d.name == "zod")
    assert root_zod.version == "^3.23.0"
    deep_zod = next(d for d in res.dependencies if d.manifest_file == "a/b/c/d/e/package.json" and d.name == "zod")
    assert deep_zod.resolved_version == "3.23.8"
    yarn_lodash = next(d for d in res.dependencies if d.manifest_file == "sub/yarn/package.json" and d.name == "lodash")
    assert yarn_lodash.resolved_version == "4.17.21"
    assert any(d.name == "org.typelevel:cats-core" for d in res.dependencies)
    assert any(d.name == "rules_cc" and d.ecosystem == "bazel" for d in res.dependencies)


# ---------------------------------------------------------------------------
# 6. Vietnamese đ/Đ FTS5 search, include_globs refresh, digests, DB enum, JobManager shutdown
# ---------------------------------------------------------------------------
def test_vietnamese_d_fts5_search_matches_ascii_and_preserves_build_match_query(tmp_path: Path):
    assert build_match_query("lỗi đăng nhập") == '"lỗi" AND "đăng"* AND "nhập"*'
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("vi_test", has_git=False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec("dang_nhap.py", "python", 50, 1, "a" * 64, False))
        nid = node_id("dang_nhap.py", "xu_ly_dang_nhap", NodeKind.FUNCTION)
        store.add_nodes([
            Node(id=nid, kind=NodeKind.FUNCTION, label="xu_ly_dang_nhap", qualified_name="xu_ly_dang_nhap",
                 file="dang_nhap.py", line_start=1, line_end=3),
        ])
        hits = search(conn, "đăng nhập")
        assert any(n.id == nid for n, _ in hits)
    finally:
        conn.close()


def test_include_globs_persists_across_refresh_and_row_digest_hits_on_cosmetic_edit(tmp_path: Path):
    root = tmp_path / "proj"
    _write(root, "src/core/a.py", "from src.core.b import helper\n\ndef entry():\n    return helper()\n")
    _write(root, "src/core/b.py", "def helper():\n    return 1\n")
    _write(root, "other/outside.py", "def ignored():\n    return 2\n")

    db_path = tmp_path / "graph.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("proj", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(),
                      include_globs=["src/core/**"]).run()
        assert res.state == "hoan_tat"
        assert "other/outside.py" not in store.file_records()
        assert store.last_include_globs() == ["src/core/**"]

        # Thêm tệp mới ngoài include_globs → refresh KHÔNG được đưa vào graph.db!
        _write(root, "other/new_outside.py", "def still_ignored():\n    return 3\n")
        ref = refresh_project(store, root)
        assert ref.added == 0
        assert "other/new_outside.py" not in store.file_records()

        # Kiểm tra file-row-digests khớp với DB sau khi các ref đã được phân giải (không luôn trượt 100%):
        db_digests = snapshot_db_row_digests(conn, ["src/core/a.py"])
        x = extract_generic(root, "src/core/a.py", "python", is_test=False)
        fnode = Node(id=file_node_id("src/core/a.py"), kind=NodeKind.FILE, label="a.py",
                     qualified_name="src/core/a.py", file="src/core/a.py")
        new_digest = compute_file_row_digest("src/core/a.py", [fnode, *x.nodes], x.edges, x.refs)
        assert new_digest.combined_digest == db_digests["src/core/a.py"].combined_digest
    finally:
        conn.close()


def test_db_enum_loaded_without_tables_cleared_by_clear_graph_and_rb22_logs_source(tmp_path: Path):
    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("db_test", has_git=False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec("a.py", "python", 10, 1, "a" * 64, False))
        src_id = node_id("a.py", "f", NodeKind.FUNCTION)
        dst_id = node_id("a.py", "g", NodeKind.FUNCTION)
        store.add_nodes([
            Node(id=src_id, kind=NodeKind.FUNCTION, label="f", qualified_name="f", file="a.py", line_start=1, line_end=2),
            Node(id=dst_id, kind=NodeKind.FUNCTION, label="g", qualified_name="g", file="a.py", line_start=5, line_end=6),
        ])
        # RB22: dòng 99 nằm ngoài 1..2 -> phải ghi `src_id -> dst_id`
        store.insert_edges([Edge(source=src_id, target=dst_id, type=EdgeType.CALLS, line=99, col=0)])
        detail = conn.execute("SELECT chi_tiet FROM loi_phan_tich WHERE loai = 'extract'").fetchone()[0]
        assert src_id in detail and dst_id in detail

        db_store = DbStore(conn)
        db_store.replace_all([], [], [DbEnumRecord(schema="public", name="role", values=("admin", "user"))])
        snap = db_store.load_snapshot()
        assert len(snap.enums) == 1 and snap.enums[0].name == "role"

        store.clear_graph()
        assert db_store.load_snapshot().enums == []
    finally:
        conn.close()


def test_mapping_parse_location_normalise_and_tested_by_graphify_instantiates(tmp_path: Path):
    assert parse_location("L0") is None
    assert parse_location("0") is None
    assert parse_location("5") == 5
    assert parse_location("L12-L15") == 12
    assert parse_location("L12:4") == 12
    assert "HTTP_CALLS" in NEEDS_EVIDENCE and "HANDLES" in NEEDS_EVIDENCE

    _write(tmp_path, "src/app.py", "x = 1\n")
    root_res = tmp_path.resolve()
    assert normalise_rel_path("src//app.py", root_res) == "src/app.py"
    assert normalise_rel_path("C:foo.py", root_res) == ""

    conn = open_graph_db(tmp_path / "tb.db")
    try:
        store = GraphStore(conn)
        store.init_project("tb", has_git=False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec("src/svc.py", "python", 10, 1, "a" * 64, False))
        store.add_file(run_id, FileRec("tests/test_svc.py", "python", 10, 1, "b" * 64, True))
        svc = node_id("src/svc.py", "Svc", NodeKind.CLASS)
        tst = node_id("tests/test_svc.py", "test_svc", NodeKind.FUNCTION)
        store.add_nodes([
            Node(id=svc, kind=NodeKind.CLASS, label="Svc", qualified_name="Svc", file="src/svc.py", line_start=1, line_end=5),
            Node(id=tst, kind=NodeKind.FUNCTION, label="test_svc", qualified_name="test_svc", file="tests/test_svc.py", line_start=1, line_end=5, is_test=True),
        ])
        store.add_edges([
            Edge(source=tst, target=svc, type=EdgeType.REFERENCES, subtype="graphify.instantiates", line=2, col=0),
        ])
        assert derive_tested_by(store) == 1
    finally:
        conn.close()


def test_job_manager_shutdown_handles_unstarted_thread_safely():
    class _Dummy:
        pass

    jm = JobManager(_Dummy(), _Dummy())  # type: ignore[arg-type]
    unstarted = threading.Thread(target=lambda: None, daemon=True)
    jm._threads.append(unstarted)
    # Không được ném `RuntimeError: cannot join thread before it is started`
    jm.shutdown()


def test_publish_pipeline_artifacts_restores_backup_on_dir_swap_error(tmp_path: Path, monkeypatch):
    out = tmp_path / "out"
    old_dir = out / "wiki"
    old_dir.mkdir(parents=True)
    (old_dir / "keep.md").write_text("old-content", encoding="utf-8")

    stage = tmp_path / "stage"
    new_dir = stage / "wiki"
    new_dir.mkdir(parents=True)
    (new_dir / "new.md").write_text("new-content", encoding="utf-8")

    import nexgraph_engine.pipeline.pages as pages_mod

    orig_replace = pages_mod._replace_shared
    calls = {"n": 0}

    def flaky_replace(src: Path, dest: Path) -> None:
        calls["n"] += 1
        if calls["n"] == 2:  # lần 1: dest -> backup (OK), lần 2: entry -> dest (FAIL), lần 3: backup -> dest (khôi phục!)
            raise OSError("simulated swap error")
        orig_replace(src, dest)

    monkeypatch.setattr(pages_mod, "_replace_shared", flaky_replace)
    with pytest.raises(OSError, match="simulated swap error"):
        publish_pipeline_artifacts(stage, out)
    # Thư mục cũ phải được khôi phục nguyên vẹn, không bị xóa mất!
    assert (out / "wiki" / "keep.md").read_text(encoding="utf-8") == "old-content"


def test_legacy_indexer_wires_electron_ipc_channel_edges(tmp_path: Path):
    root = tmp_path / "elec"
    _write(root, "src/main.ts", "export function register() {\n  ipcMain.handle('notes:save', async () => true);\n}\n")
    _write(root, "src/renderer.ts", "export async function saveNote() {\n  return ipcRenderer.invoke('notes:save');\n}\n")
    conn = open_graph_db(tmp_path / "elec.db")
    try:
        store = GraphStore(conn)
        store.init_project("elec", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        rows = conn.execute(
            "SELECT loai_canh, loai_con FROM canh WHERE loai_con LIKE 'channel.%'"
        ).fetchall()
        assert any(r[0] == "CALLS" and r[1] == "channel.ipc_invoke" for r in rows)
    finally:
        conn.close()


def test_p3c_go_internal_imports_resolve_with_slashes_hyphens_and_nested_gomod(tmp_path: Path):
    """P3C #1: `go_pkg_<rel_pkg>` với dấu `/` và `-` (cả nested `go.mod`) phải nối `IMPORTS`, không nhầm gói ngoài."""
    root = tmp_path / "goapp"
    _write(root, "go.mod", "module github.com/acme/goapp\n\ngo 1.22\n")
    _write(root, "internal/parser/parser.go", "package parser\n\nfunc Parse() int { return 1 }\n")
    _write(root, "pkg/my-mod/helper.go", "package mymod\n\nfunc Help() int { return 2 }\n")
    _write(
        root,
        "cmd/app/main.go",
        (
            "package main\n\n"
            "import (\n"
            '    "github.com/acme/goapp/internal/parser"\n'
            '    "github.com/acme/goapp/pkg/my-mod"\n'
            '    "github.com/gin-gonic/gin"\n'
            ")\n\n"
            "func main() { parser.Parse(); mymod.Help(); _ = gin.Mode }\n"
        ),
    )
    # Gói cục bộ tên `gin` không được bị gói ngoài `github.com/gin-gonic/gin` nối nhầm
    _write(root, "internal/gin/local.go", "package gin\n\nfunc Local() {}\n")

    conn = open_graph_db(tmp_path / "goapp.db")
    try:
        store = GraphStore(conn)
        store.init_project("goapp", has_git=False)
        res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        imports = {
            (r[0], r[1])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'IMPORTS'"
            )
        }
        assert ("cmd/app/main.go#file", "internal/parser/parser.go#file") in imports
        assert ("cmd/app/main.go#file", "pkg/my-mod/helper.go#file") in imports
        assert ("cmd/app/main.go#file", "internal/gin/local.go#file") not in imports

        # Kiểm trực tiếp trường hợp slug chứa tiền tố module lồng nhau (`go_pkg_github_com_acme_goapp_internal_parser`)
        store.add_unresolved([
            UnresolvedRef(
                source="pkg/my-mod/helper.go#file",
                name="go_pkg_github_com_acme_goapp_internal_parser",
                type=EdgeType.IMPORTS,
                line=1,
                col=0,
            ),
            UnresolvedRef(
                source="pkg/my-mod/helper.go#file",
                name="go_pkg_github.com/acme/goapp/internal/parser",
                type=EdgeType.IMPORTS,
                line=2,
                col=0,
            ),
        ])
        resolve_references(store, package_name=None)
        after_imports = {
            (r[0], r[1])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'IMPORTS'"
            )
        }
        assert ("pkg/my-mod/helper.go#file", "internal/parser/parser.go#file") in after_imports
    finally:
        conn.close()


def test_p3c_js_test_runner_and_node_stdlib_blocked_from_global_unique(tmp_path: Path):
    """P3C #2: `describe`/`it`/`expect`/`vi`/`jest` và `createHash`/`randomUUID`/`writeFile`/`readFile` không chiếm đoạt hàm prod."""
    conn = open_graph_db(tmp_path / "js_block.db")
    try:
        store = GraphStore(conn)
        store.init_project("js_block", has_git=False)
        run = store.begin_run()
        store.add_file(run, FileRec("apps/daemon/skill.ts", "typescript", 120, 1, "1" * 64, False))
        store.add_file(run, FileRec("apps/web/noop.ts", "typescript", 120, 1, "2" * 64, False))
        store.add_file(run, FileRec("apps/web/app.test.ts", "typescript", 120, 1, "3" * 64, True))
        store.add_file(run, FileRec("apps/web/explicit.ts", "typescript", 120, 1, "4" * 64, False))

        n_desc = Node("apps/daemon/skill.ts::describe#function", NodeKind.FUNCTION, "describe", "describe", file="apps/daemon/skill.ts", line_start=1, line_end=3)
        n_hash = Node("apps/web/noop.ts::createHash#function", NodeKind.FUNCTION, "createHash", "createHash", file="apps/web/noop.ts", line_start=1, line_end=3)
        n_uuid = Node("apps/web/noop.ts::randomUUID#function", NodeKind.FUNCTION, "randomUUID", "randomUUID", file="apps/web/noop.ts", line_start=4, line_end=6)
        n_wf = Node("apps/web/noop.ts::writeFile#function", NodeKind.FUNCTION, "writeFile", "writeFile", file="apps/web/noop.ts", line_start=7, line_end=9)
        n_spec = Node("apps/web/app.test.ts::suite#function", NodeKind.FUNCTION, "suite", "suite", file="apps/web/app.test.ts", line_start=1, line_end=10, is_test=True)
        n_exp = Node("apps/web/explicit.ts::useLocal#function", NodeKind.FUNCTION, "useLocal", "useLocal", file="apps/web/explicit.ts", line_start=2, line_end=6)
        store.add_nodes([
            Node(file_node_id("apps/daemon/skill.ts"), NodeKind.FILE, "skill.ts", "apps/daemon/skill.ts", file="apps/daemon/skill.ts"),
            Node(file_node_id("apps/web/noop.ts"), NodeKind.FILE, "noop.ts", "apps/web/noop.ts", file="apps/web/noop.ts"),
            Node(file_node_id("apps/web/app.test.ts"), NodeKind.FILE, "app.test.ts", "apps/web/app.test.ts", file="apps/web/app.test.ts", is_test=True),
            Node(file_node_id("apps/web/explicit.ts"), NodeKind.FILE, "explicit.ts", "apps/web/explicit.ts", file="apps/web/explicit.ts"),
            n_desc, n_hash, n_uuid, n_wf, n_spec, n_exp,
        ])
        store.add_unresolved([
            # Không import -> tuyệt đối không nối `calls.global_unique`
            UnresolvedRef(n_spec.id, "describe", EdgeType.CALLS, 2, 0),
            UnresolvedRef(n_spec.id, "createHash", EdgeType.CALLS, 3, 0),
            UnresolvedRef(n_spec.id, "randomUUID", EdgeType.CALLS, 4, 0),
            UnresolvedRef(n_spec.id, "writeFile", EdgeType.CALLS, 5, 0),
            # Import tường minh -> vẫn nối đúng bình thường!
            UnresolvedRef(file_node_id("apps/web/explicit.ts"), "./noop.ts", EdgeType.IMPORTS, 1, 0),
            UnresolvedRef(n_exp.id, "createHash", EdgeType.CALLS, 3, 0),
        ])
        resolve_references(store, package_name=None)
        calls = {
            (r[0], r[1])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        }
        assert (n_spec.id, n_desc.id) not in calls
        assert (n_spec.id, n_hash.id) not in calls
        assert (n_spec.id, n_uuid.id) not in calls
        assert (n_spec.id, n_wf.id) not in calls
        assert (n_exp.id, n_hash.id) in calls
    finally:
        conn.close()


def test_p3c_discovery_marks_rust_test_rs_and_skips_generated_protobuf_and_ts(tmp_path: Path):
    """P3C #3: `*/test.rs` được gắn `is_test=True`; `.pb.go`/`_pb2.py`/`.pb.cc`/`.pb.h`/`.generated.ts` bị bỏ qua."""
    _write(tmp_path, "crates/core/src/lib.rs", "pub fn ok() {}\n")
    _write(tmp_path, "crates/core/src/test.rs", "#[test]\nfn t() {}\n")
    _write(tmp_path, "test.rs", "#[test]\nfn root_t() {}\n")
    _write(tmp_path, "proto/scip.pb.go", "package scip\nfunc Generated() {}\n")
    _write(tmp_path, "proto/scip_pb2.py", "def generated(): pass\n")
    _write(tmp_path, "proto/scip.pb.cc", "void generated() {}\n")
    _write(tmp_path, "proto/scip.pb.h", "void generated();\n")
    _write(tmp_path, "src/schema.generated.ts", "export type Gen = {};\n")

    assert is_test_path("crates/core/src/test.rs") is True
    assert is_test_path("test.rs") is True
    found = {f.rel_path: f for f in discover(tmp_path)}
    assert "crates/core/src/lib.rs" in found and found["crates/core/src/lib.rs"].is_test is False
    assert "crates/core/src/test.rs" in found and found["crates/core/src/test.rs"].is_test is True
    assert "test.rs" in found and found["test.rs"].is_test is True
    for gen in ("proto/scip.pb.go", "proto/scip_pb2.py", "proto/scip.pb.cc", "proto/scip.pb.h", "src/schema.generated.ts"):
        assert gen not in found


def test_p3c_markdown_references_resolve_to_doc_link_without_imports(tmp_path: Path):
    """P3C #145: liên kết Markdown `EdgeType.REFERENCES` nối thành cạnh `REFERENCES` (`doc.link`), không tạo `IMPORTS`."""
    conn = open_graph_db(tmp_path / "md_ref.db")
    try:
        store = GraphStore(conn)
        store.init_project("md_ref", has_git=False)
        run = store.begin_run()
        store.add_file(run, FileRec("docs/a.md", "markdown", 50, 1, "1" * 64, False))
        store.add_file(run, FileRec("docs/b.md", "markdown", 50, 1, "2" * 64, False))
        store.add_file(run, FileRec("src/app.py", "python", 50, 1, "3" * 64, False))
        store.add_nodes([
            Node(file_node_id("docs/a.md"), NodeKind.FILE, "a.md", "docs/a.md", file="docs/a.md"),
            Node(file_node_id("docs/b.md"), NodeKind.FILE, "b.md", "docs/b.md", file="docs/b.md"),
            Node(file_node_id("src/app.py"), NodeKind.FILE, "app.py", "src/app.py", file="src/app.py"),
        ])
        store.add_unresolved([
            UnresolvedRef(file_node_id("docs/a.md"), "./b.md", EdgeType.REFERENCES, 3, 10),
            UnresolvedRef(file_node_id("docs/b.md"), "./a.md", EdgeType.REFERENCES, 2, 10),
            UnresolvedRef(file_node_id("docs/a.md"), "../src/app.py", EdgeType.REFERENCES, 4, 10),
        ])
        resolve_references(store, package_name=None)
        edges = {
            (r[0], r[1], r[2], r[3])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.loai_canh, c.loai_con FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            )
        }
        assert ("docs/a.md#file", "docs/b.md#file", "REFERENCES", "doc.link") in edges
        assert ("docs/b.md#file", "docs/a.md#file", "REFERENCES", "doc.link") in edges
        assert ("docs/a.md#file", "src/app.py#file", "REFERENCES", "doc.link") in edges
        assert not any(kind == "IMPORTS" for _, _, kind, _ in edges)
    finally:
        conn.close()
