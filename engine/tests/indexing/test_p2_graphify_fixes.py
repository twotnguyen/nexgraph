"""Comprehensive unit tests for Phase 2 E1 graphify fixes (Items 1-7)."""
from __future__ import annotations

import os
import platform
import time
from pathlib import Path

import pytest

from graphify import __main__ as graphify_main
from graphify import extract as gx
from graphify import ids as graphify_ids
from graphify import install as graphify_install
from graphify.extractors import resolution as gres
from graphify.extractors.base import set_active_scan_root


def _write(base: Path, rel: str, text: str) -> Path:
    path = base / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    return path


# ── Item 1: Per-file 9-cache preservation & explicit reset ───────────────────


def test_per_file_extract_preserves_workspace_and_tsconfig_caches_for_same_root(tmp_path: Path) -> None:
    repo = tmp_path / "mono"
    _write(repo, "package.json", '{"name": "mono", "workspaces": ["packages/*"]}\n')
    _write(
        repo,
        "tsconfig.json",
        '{"compilerOptions": {"baseUrl": ".", "paths": {"@shared/*": ["packages/shared/src/*"]}}}\n',
    )
    _write(repo, "packages/shared/package.json", '{"name": "@mono/shared", "main": "./src/index.ts"}\n')
    _write(repo, "packages/shared/src/index.ts", "export function util() { return 1; }\n")
    f1 = _write(repo, "packages/app/src/a.ts", 'import { util } from "@mono/shared";\nexport const a = () => util();\n')
    f2 = _write(repo, "packages/app/src/b.ts", 'import { util } from "@shared/index";\nexport const b = () => util();\n')

    gx.clear_extraction_caches()
    gx.extract([f1], root=repo, cache_root=tmp_path / "cache", parallel=False)
    ws_before = dict(gx._WORKSPACE_PACKAGE_CACHE)
    ts_before = dict(gx._TSCONFIG_ALIAS_CACHE)
    assert ws_before, "workspace package cache should be populated after first file"
    assert ts_before, "tsconfig alias cache should be populated after first file"

    # Second single-file extraction on the SAME root must keep warm caches intact.
    gx.extract([f2], root=repo, cache_root=tmp_path / "cache", parallel=False)
    for k in ws_before:
        assert k in gx._WORKSPACE_PACKAGE_CACHE
    for k in ts_before:
        assert k in gx._TSCONFIG_ALIAS_CACHE

    # Editing tsconfig.json (bumping mtime/size) must immediately refresh aliases.
    _write(repo, "packages/shared/src/v2.ts", "export function v2() { return 2; }\n")
    tsconfig = repo / "tsconfig.json"
    tsconfig.write_text(
        '{"compilerOptions": {"baseUrl": ".", "paths": {"@alt/*": ["packages/shared/src/*"]}}}\n',
        encoding="utf-8",
        newline="\n",
    )
    st = tsconfig.stat()
    os.utime(tsconfig, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    f3 = _write(repo, "packages/app/src/c.ts", 'import { v2 } from "@alt/v2";\nexport const c = () => v2();\n')
    res3 = gx.extract([f3], root=repo, cache_root=tmp_path / "cache", parallel=False)
    assert any(
        e.get("relation") == "imports" and "packages_shared_src_v2" in str(e.get("target", ""))
        for e in res3["edges"]
    )

    # Switching to another root invalidates caches, and explicit reset clears them.
    other = tmp_path / "other"
    other_f = _write(other, "index.ts", "export function z() { return 0; }\n")
    gx.extract([other_f], root=other, cache_root=tmp_path / "cache2", parallel=False)
    assert not any(str(repo) in k for k in gx._WORKSPACE_PACKAGE_CACHE)

    gx.clear_extraction_caches()
    assert len(gx._WORKSPACE_PACKAGE_CACHE) == 0
    assert len(gx._TSCONFIG_ALIAS_CACHE) == 0
    assert len(gx._TSCONFIG_BASEURL_CACHE) == 0
    assert len(gx._PACKAGE_IMPORTS_CACHE) == 0


# ── Item 2: GRAPHIFY_NO_AUTO_REFRESH=1 & zero platform.system() spawns ───────


def test_graphify_no_auto_refresh_skips_skill_checks_and_platform_system(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    def _record_dest(name: str) -> Path:
        calls.append(f"dest:{name}")
        return Path(".")

    monkeypatch.setenv("GRAPHIFY_NO_AUTO_REFRESH", "1")
    monkeypatch.setattr(graphify_main, "_refresh_stale_skills", lambda: calls.append("refresh"))
    monkeypatch.setattr(graphify_main, "_refresh_v1_opencode_plugins", lambda: calls.append("opencode"))
    monkeypatch.setattr(graphify_main, "_platform_skill_destination", _record_dest)
    monkeypatch.setattr(graphify_main, "_check_skill_version", lambda *a, **kw: calls.append("check"))
    monkeypatch.setattr(graphify_main.sys, "argv", ["graphify", "--version"])
    monkeypatch.setattr(platform, "system", lambda: (_ for _ in ()).throw(AssertionError("platform.system called")))

    graphify_main.main()
    assert calls == []

    # Direct Hermes destination lookup must use sys.platform instead of platform.system().
    dst = graphify_install._platform_skill_destination("hermes")
    assert dst.name == "SKILL.md"


def test_skill_version_check_computes_destinations_linearly(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    dest_calls: list[str] = []
    monkeypatch.delenv("GRAPHIFY_NO_AUTO_REFRESH", raising=False)
    platforms = ["claude", "codex", "gemini", "opencode"]
    monkeypatch.setattr(graphify_main, "_skill_platforms", lambda: platforms)

    def _fake_dest(name: str) -> Path:
        dest_calls.append(name)
        return tmp_path / name / "SKILL.md"

    monkeypatch.setattr(graphify_main, "_platform_skill_destination", _fake_dest)
    monkeypatch.setattr(graphify_main, "_refresh_stale_skills", lambda: None)
    monkeypatch.setattr(graphify_main, "_refresh_v1_opencode_plugins", lambda: None)
    monkeypatch.setattr(graphify_main.sys, "argv", ["graphify", "--version"])

    graphify_main.main()
    # O(N): each platform destination resolved exactly once (not N*N times).
    assert dest_calls == platforms


# ── Item 3: Rust extractor fixes ─────────────────────────────────────────────


def test_rust_full_use_paths_mod_decls_generic_impl_and_kinds(tmp_path: Path) -> None:
    repo = tmp_path / "rust_app"
    _write(repo, "src/parser.rs", "pub struct Parser;\n")
    lib_rs = _write(
        repo,
        "src/lib.rs",
        """\
mod parser;
mod missing_mod;

use crate::foo::bar::Config;
use super::utils::helper as h;
use self::sub::{Alpha, nested::Beta as B};
use serde::Serialize;

impl<'tree> Node<'tree> {
    pub fn kind(&self) -> &'tree str { "node" }
}

pub struct Node<'tree> {
    pub raw: &'tree str,
}

pub enum TokenKind {
    Ident,
    Number,
}

pub trait Matcher {
    fn matches(&self) -> bool;
}

impl<L> RuleConfig<L> {
    pub fn compile(&self) {}
}

pub struct RuleConfig<L> {
    pub lang: L,
}
""",
    )
    res = gx.extract([lib_rs], root=repo, cache_root=tmp_path / "cache", parallel=False)
    import_edges = [e for e in res["edges"] if e.get("relation") == "imports_from"]
    import_targets = {e["target"] for e in import_edges}

    assert "crate::foo::bar::Config" in import_targets
    assert "super::utils::helper" in import_targets
    assert "self::sub::Alpha" in import_targets
    assert "self::sub::nested::Beta" in import_targets
    assert "serde::Serialize" in import_targets
    # `mod parser;` resolved to existing `src/parser.rs` -> canonical GID `src_parser`
    assert "src_parser" in import_targets
    # `mod missing_mod;` stays portable without leaking host path
    assert "self::missing_mod" in import_targets
    assert any((e.get("metadata") or {}).get("rust_mod") == "missing_mod" for e in import_edges)

    # No phantom generic class nodes (`Node<'tree>` or `RuleConfig<L>`)
    labels = [n["label"] for n in res["nodes"] if n.get("source_file")]
    assert not any("<" in lbl or "'tree" in lbl for lbl in labels), f"unexpected generic labels: {labels}"

    by_label = {n["label"]: n for n in res["nodes"] if n.get("source_file")}
    assert by_label["Node"]["metadata"] == {"language": "rust", "kind": "struct"}
    assert by_label["TokenKind"]["metadata"] == {"language": "rust", "kind": "enum"}
    assert by_label["Matcher"]["metadata"] == {"language": "rust", "kind": "trait"}
    assert by_label["RuleConfig"]["metadata"] == {"language": "rust", "kind": "struct"}

    # Methods from `impl<'tree> Node<'tree>` and `impl<L> RuleConfig<L>` attach to clean struct nodes.
    method_edges = {(e["source"], e["target"]) for e in res["edges"] if e.get("relation") == "method"}
    assert (by_label["Node"]["id"], by_label[".kind()"]["id"]) in method_edges
    assert (by_label["RuleConfig"]["id"], by_label[".compile()"]["id"]) in method_edges


# ── Item 4: Scala & Go imports ───────────────────────────────────────────────


def test_scala_imports_preserve_full_dotted_package_paths(tmp_path: Path) -> None:
    repo = tmp_path / "scala_app"
    src = _write(
        repo,
        "src/Main.scala",
        """\
package io.shiftleft.app

import io.shiftleft.codepropertygraph.Cpg
import io.shiftleft.semanticcpg.{A, B => BAlias, Ignored => _}
import io.shiftleft.utils._
import scala.util.Try, scala.collection.mutable.ListBuffer

object Main {
  def run(): Unit = {}
}
""",
    )
    res = gx.extract([src], root=repo, cache_root=tmp_path / "cache", parallel=False)
    imp_edges = [e for e in res["edges"] if e.get("relation") == "imports"]
    targets = {e["target"] for e in imp_edges}
    assert "io.shiftleft.codepropertygraph.Cpg" in targets
    assert "io.shiftleft.semanticcpg.A" in targets
    assert "io.shiftleft.semanticcpg.B" in targets
    assert "io.shiftleft.utils" in targets
    assert "scala.util.Try" in targets
    assert "scala.collection.mutable.ListBuffer" in targets
    assert "io" not in targets
    assert "io.shiftleft.semanticcpg.Ignored" not in targets
    aliased = [e for e in imp_edges if e["target"] == "io.shiftleft.semanticcpg.B"]
    assert aliased and (aliased[0].get("metadata") or {}).get("alias") == "BAlias"


def test_go_imports_normalize_internal_module_paths_and_keep_external_prefix(tmp_path: Path) -> None:
    repo = tmp_path / "go_app"
    _write(repo, "go.mod", "module example.com/my-app\n\ngo 1.22\n")
    store_go = _write(repo, "internal/my-store/store.go", "package store\n\nfunc Open() {}\n")
    main_go = _write(
        repo,
        "cmd/app/main.go",
        """\
package main

import (
    "fmt"
    "github.com/gin-gonic/gin"
    "example.com/my-app/internal/my-store"
)

func main() {
    fmt.Println(gin.Version)
    store.Open()
}
""",
    )
    # Single-file extraction (NexGraph per-file mode): internal import keeps normalized path under go_pkg_
    single = gx.extract([main_go], root=repo, cache_root=tmp_path / "cache1", parallel=False)
    imp_edges = [e for e in single["edges"] if e.get("relation") == "imports_from"]
    by_target = {e["target"]: e for e in imp_edges}
    assert "go_pkg_internal/my-store" in by_target
    assert (by_target["go_pkg_internal/my-store"].get("metadata") or {}).get("go_internal_package") == "internal/my-store"
    assert (by_target["go_pkg_internal/my-store"].get("metadata") or {}).get("go_import_path") == "example.com/my-app/internal/my-store"
    assert "go_pkg_github_com_gin_gonic_gin" in by_target
    assert "go_pkg_fmt" in by_target

    # Multi-file extraction: internal Go import still repoints onto store.go's file node!
    multi = gx.extract([main_go, store_go], root=repo, cache_root=tmp_path / "cache2", parallel=False)
    store_fid = graphify_ids.make_id(graphify_ids._file_stem(Path("internal/my-store/store.go")))
    assert any(
        e.get("relation") == "imports_from" and e.get("target") == store_fid
        for e in multi["edges"]
    )


# ── Item 5: Solidity & R privacy leak ────────────────────────────────────────


def test_solidity_and_r_unresolved_imports_never_leak_host_paths(tmp_path: Path) -> None:
    repo = tmp_path / "secret_host_user_dir" / "project"
    _write(repo, "contracts/Real.sol", "pragma solidity ^0.8.0;\ncontract Real {}\n")
    sol = _write(
        repo,
        "contracts/Token.sol",
        """\
pragma solidity ^0.8.0;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "./Missing.sol";
import "./Real.sol";
contract Token {}
""",
    )
    _write(repo, "R/real_helper.R", "helper_fn <- function(x) { x + 1 }\n")
    r_file = _write(
        repo,
        "R/main.R",
        """\
source("missing_helper.R")
source("/abs_secret_host/private_helper.R")
source("real_helper.R")
run <- function() { helper_fn(1) }
""",
    )
    prev = set_active_scan_root(repo)
    try:
        sol_res = gx.extract([sol], root=repo, cache_root=tmp_path / "cache_sol", parallel=False)
        r_res = gx.extract([r_file], root=repo, cache_root=tmp_path / "cache_r", parallel=False)
    finally:
        set_active_scan_root(prev)

    sol_targets = [str(e.get("target", "")) for e in sol_res["edges"] if e.get("relation") == "imports_from"]
    assert sol_targets
    for tgt in sol_targets:
        assert "secret_host_user_dir" not in tgt, f"Host path leaked in Solidity target: {tgt}"
    assert "contracts_real" in sol_targets
    assert "contracts_missing_sol" in sol_targets
    assert "openzeppelin_contracts_token_erc20_erc20_sol" in sol_targets

    r_targets = [str(e.get("target", "")) for e in r_res["edges"] if e.get("relation") == "imports_from"]
    assert r_targets
    for tgt in r_targets:
        assert "secret_host_user_dir" not in tgt, f"Host path leaked in R target: {tgt}"
        assert "abs_secret_host" not in tgt, f"Absolute source() path leaked in R target: {tgt}"
    assert "r_real_helper" in r_targets


# ── Item 6: Monorepo resolution ──────────────────────────────────────────────


def test_monorepo_resolution_lerna_file_deps_svelte_mjs_dist_and_conditions(tmp_path: Path) -> None:
    gx.clear_extraction_caches()

    # 1. lerna.json workspace (no pnpm-workspace.yaml, no package.json workspaces)
    lerna_repo = tmp_path / "lerna_mono"
    _write(lerna_repo, "lerna.json", '{"packages": ["libs/*"]}\n')
    _write(lerna_repo, "libs/core/package.json", '{"name": "@lerna/core", "main": "./dist/index.js"}\n')
    lerna_src = _write(lerna_repo, "libs/core/src/index.ts", "export const core = 1;\n")
    lerna_app = _write(lerna_repo, "apps/web/index.ts", "")
    assert gres._resolve_workspace_import("@lerna/core", lerna_app.parent) == lerna_src

    # 2. "file:../..." and "file:src/*" without any workspace root
    file_repo = tmp_path / "file_deps"
    _write(
        file_repo,
        "app/package.json",
        '{"name": "app", "dependencies": {"@local/util": "file:../local-util", "mods": "file:src/*"}}\n',
    )
    local_util = _write(file_repo, "local-util/src/index.ts", "export const u = 1;\n")
    _write(file_repo, "app/src/feat/package.json", '{"name": "@local/feat", "main": "./index.ts"}\n')
    local_feat = _write(file_repo, "app/src/feat/index.ts", "export const f = 2;\n")
    app_dir = (file_repo / "app").resolve()
    assert gres._resolve_workspace_import("@local/util", app_dir) == local_util
    assert gres._resolve_workspace_import("@local/feat", app_dir) == local_feat

    # 3. SvelteKit src/lib/, bun, solid, and custom *-source export conditions
    cond_repo = tmp_path / "cond_mono"
    _write(cond_repo, "package.json", '{"name": "cond", "workspaces": ["packages/*"]}\n')
    _write(
        cond_repo,
        "packages/kit/package.json",
        '{"name": "@acme/kit", "exports": {".": {"import": "./dist/index.js"}}}\n',
    )
    kit_idx = _write(cond_repo, "packages/kit/src/lib/index.ts", "export const k = 1;\n")
    kit_btn = _write(cond_repo, "packages/kit/src/lib/Button.svelte", "<script>export let x;</script>\n")

    _write(
        cond_repo,
        "packages/mermaid/package.json",
        (
            '{"name": "@acme/mermaid", "exports": {\n'
            '  ".": {"mermaid-source": "./src/mermaid.ts", "default": "./dist/mermaid.js"},\n'
            '  "./bun": {"bun": "./src/bun.ts", "default": "./dist/bun.js"},\n'
            '  "./solid": {"solid": "./src/solid.tsx", "default": "./dist/solid.js"}\n'
            '}}\n'
        ),
    )
    m_src = _write(cond_repo, "packages/mermaid/src/mermaid.ts", "export const m = 1;\n")
    b_src = _write(cond_repo, "packages/mermaid/src/bun.ts", "export const b = 1;\n")
    s_src = _write(cond_repo, "packages/mermaid/src/solid.tsx", "export const s = 1;\n")

    consumer = _write(cond_repo, "packages/consumer/index.ts", "")
    assert gres._resolve_workspace_import("@acme/kit", consumer.parent) == kit_idx
    assert gres._resolve_workspace_import("@acme/kit/Button", consumer.parent) == kit_btn
    assert gres._resolve_workspace_import("@acme/mermaid", consumer.parent) == m_src
    assert gres._resolve_workspace_import("@acme/mermaid/bun", consumer.parent) == b_src
    assert gres._resolve_workspace_import("@acme/mermaid/solid", consumer.parent) == s_src

    # 4. .mjs -> .d.mts and dist/ -> src/ fallback in _resolve_js_import_path
    dts_file = _write(tmp_path / "esm", "types/mod.d.mts", "export declare const x: number;\n")
    assert gres._resolve_js_import_path(tmp_path / "esm" / "types" / "mod.mjs") == dts_file

    dist_src = _write(tmp_path / "dist_pkg", "src/helper.ts", "export const h = 1;\n")
    assert gres._resolve_js_import_path(tmp_path / "dist_pkg" / "dist" / "helper.mjs") == dist_src


# ── Item 7: C/C++, TS kinds, Python attr reads/nested/imports, ids, perf, JS top-level ──


def test_c_structs_typedefs_enums_and_extern_c_header_stays_c(tmp_path: Path) -> None:
    repo = tmp_path / "c_proj"
    header = _write(
        repo,
        "include/cbm.h",
        """\
#ifndef CBM_H
#define CBM_H
#ifdef __cplusplus
extern "C" {
#endif

typedef struct cbm_node {
    int id;
    struct cbm_node *next;
} cbm_node_t;

enum cbm_kind {
    CBM_FILE = 1,
    CBM_FUNC = 2,
};

union cbm_val {
    int i;
    double d;
};

int cbm_init(struct cbm_node *n);

#ifdef __cplusplus
}
#endif
#endif
""",
    )
    cpp_hdr = _write(repo, "include/real_cpp.h", "namespace demo { class Widget { public: void draw(); }; }\n")

    assert gx._is_cpp_header(header) is False
    assert gx._is_cpp_header(cpp_hdr) is True

    res = gx.extract([header], root=repo, cache_root=tmp_path / "cache", parallel=False)
    labels = {n["label"]: n for n in res["nodes"] if n.get("source_file")}
    assert "cbm_node" in labels
    assert "cbm_node_t" in labels
    assert "cbm_kind" in labels
    assert "CBM_FILE" in labels
    assert "CBM_FUNC" in labels
    assert "cbm_val" in labels
    assert labels["cbm_node"]["metadata"]["language"] == "c"
    assert labels["cbm_node"]["metadata"]["kind"] == "struct"
    assert labels["cbm_kind"]["metadata"]["language"] == "c"
    assert labels["cbm_kind"]["metadata"]["kind"] == "enum"
    assert labels["cbm_val"]["metadata"]["language"] == "c"
    assert labels["cbm_val"]["metadata"]["kind"] == "union"
    assert any(
        e.get("relation") == "case_of" and e.get("target") == labels["CBM_FILE"]["id"]
        for e in res["edges"]
    )


def test_ts_interface_type_enum_preserve_kind_metadata(tmp_path: Path) -> None:
    repo = tmp_path / "ts_kinds"
    ts_file = _write(
        repo,
        "src/types.ts",
        """\
export interface Shape { area(): number; }
export enum Color { Red, Blue }
export type Point = { x: number; y: number };
export abstract class BaseShape implements Shape { abstract area(): number; }
export class Circle extends BaseShape { area(): number { return 1; } }
""",
    )
    res = gx.extract([ts_file], root=repo, cache_root=tmp_path / "cache", parallel=False)
    by_label = {n["label"]: n for n in res["nodes"] if n.get("source_file")}
    assert by_label["Shape"]["metadata"]["kind"] == "interface"
    assert by_label["Color"]["metadata"]["kind"] == "enum"
    assert by_label["Point"]["metadata"]["kind"] == "type_alias"
    assert by_label["BaseShape"]["metadata"]["kind"] == "abstract_class"
    assert by_label["Circle"]["metadata"]["kind"] == "class"


def test_python_attr_reads_not_in_raw_calls_and_nested_imports_classes_prefixes(tmp_path: Path) -> None:
    repo = tmp_path / "py_proj"
    helper = _write(repo, "pkg/helper.py", "def compute():\n    return 42\n")
    model = _write(
        repo,
        "pkg/model.py",
        """\
class Account:
    @property
    def balance(self) -> int:
        return 100
""",
    )
    app = _write(
        repo,
        "pkg/app.py",
        """\
from pkg.model import Account

class Outer:
    class Inner:
        def run(self):
            return 1

def read_balance(acc: Account) -> int:
    import json
    from pkg.helper import compute

    class LocalHandler:
        def handle(self):
            return compute()

    h = LocalHandler()
    return acc.balance + h.handle() + len(json.dumps({}))
""",
    )
    # Single-file extraction: raw_calls must NOT contain _python_attr_read entries!
    single_per_file = gx.extract_python(app)
    assert not any(rc.get("_python_attr_read") for rc in single_per_file.get("raw_calls", []))
    assert any(rc.get("_python_attr_read") and rc.get("callee") == "balance" for rc in single_per_file.get("python_attr_reads", []))

    # Function-scoped imports, class nested inside function, and Outer.Inner prefix!
    single_res = gx.extract([app], root=repo, cache_root=tmp_path / "cache1", parallel=False)
    import_targets = {e["target"] for e in single_res["edges"] if e.get("relation") in ("imports", "imports_from")}
    assert "json" in import_targets
    assert "pkg_helper" in import_targets

    labels = {n["label"]: n for n in single_res["nodes"] if n.get("source_file")}
    assert "Outer" in labels
    assert "Outer.Inner" in labels
    assert labels["Outer.Inner"]["metadata"].get("type_path") == "Outer.Inner"
    assert "LocalHandler" in labels
    assert ".handle()" in labels

    # Multi-file extraction: @property read STILL resolves as `references` (`property_read`), NOT `calls`!
    multi = gx.extract([app, model, helper], root=repo, cache_root=tmp_path / "cache2", parallel=False)
    prop_edges = [
        e for e in multi["edges"]
        if e.get("relation") == "references" and e.get("context") == "property_read"
    ]
    assert prop_edges, "Cross-file Python @property read should still resolve via python_attr_reads"


def test_main_py_vs_dunder_main_py_have_distinct_gids() -> None:
    assert graphify_ids._file_stem(Path("pkg/main.py")) != graphify_ids._file_stem(Path("pkg/__main__.py"))
    assert gx._file_node_id(Path("pkg/main.py")) != gx._file_node_id(Path("pkg/__main__.py"))
    assert gx._file_node_id(Path("main.py")) != gx._file_node_id(Path("__main__.py"))
    assert gx._file_node_id(Path("pkg/__main__.py")) == "pkg_dunder_main"
    assert gx._file_node_id(Path("pkg/main.py")) == "pkg_main"


def test_js_ts_top_level_module_calls_and_linear_ast_memo_perf(tmp_path: Path) -> None:
    repo = tmp_path / "ts_cli"
    cli = _write(
        repo,
        "src/cli.ts",
        """\
function helper() { return 1; }
function registerCommands(prog: any) { return helper(); }

const program = createProgram();
registerCommands(program);
bootApp();
""",
    )
    res = gx.extract([cli], root=repo, cache_root=tmp_path / "cache1", parallel=False)
    file_nid = gx._file_node_id(Path("src/cli.ts"))
    by_label = {n["label"]: n["id"] for n in res["nodes"] if n.get("source_file")}
    # Direct top-level call to in-file function emits file -> registerCommands edge.
    assert any(
        e.get("relation") == "calls"
        and e.get("source") == file_nid
        and e.get("target") == by_label["registerCommands()"]
        for e in res["edges"]
    )
    # Direct top-level call to external/cross-file functions recorded in raw_calls under file_nid.
    per_file = gx.extract_js(cli)
    top_raw_callees = {rc["callee"] for rc in per_file.get("raw_calls", []) if rc["caller_nid"] == gx._make_id(str(cli))}
    assert "createProgram" in top_raw_callees
    assert "bootApp" in top_raw_callees

    # Large synthetic TS class with many destructured `this` calls stays fast (O(N), not O(N^2)).
    lines = ["export class BigService {", "  svc: any;", "  run() {", "    const { svc } = this;"]
    for i in range(150):
        lines.append(f"    {{ const v{i} = {i}; svc.step{i}(v{i}); }}")
    lines.append("  }")
    lines.append("}")
    big_ts = _write(repo, "src/big.ts", "\n".join(lines) + "\n")
    t0 = time.perf_counter()
    big_res = gx.extract_js(big_ts)
    elapsed = time.perf_counter() - t0
    assert elapsed < 3.0, f"Large TS extraction regressed to slow quadratic behavior: {elapsed:.2f}s"
    assert any(
        rc.get("callee") == "step149" and rc.get("receiver") == "svc" and rc.get("ts_this_field")
        for rc in big_res.get("raw_calls", [])
    )


def test_scala_jvm_stdlib_globals_do_not_hijack_project_ast_classes(tmp_path: Path) -> None:
    repo = tmp_path / "scala_ast"
    ast_file = _write(
        repo,
        "src/Ast.scala",
        """\
package demo.ast

class List(val items: Int)
class Try(val body: Int)
class Helper(val x: Int)
""",
    )
    caller_file = _write(
        repo,
        "src/Worker.scala",
        """\
package demo.worker

object Worker {
  def run(x: Int): Int = {
    val xs = List(1, 2, 3)
    val t = Try(x)
    val opt = Option(x)
    val s = Some(x)
    val seq = Seq(1)
    val vec = Vector(1)
    val l = Left(1)
    val r = Right(2)
    val f = Future(x)
    val ok = Success(x)
    val err = Failure(new RuntimeException("boom"))
    val h = Helper(x)
    h.x
  }
}
""",
    )
    res = gx.extract([ast_file, caller_file], root=repo, cache_root=tmp_path / "cache", parallel=False)
    by_id = {n["id"]: n for n in res["nodes"]}
    call_targets = {
        by_id[e["target"]]["label"]
        for e in res["edges"]
        if e.get("relation") == "calls" and e.get("target") in by_id
    }
    assert "List" not in call_targets
    assert "Try" not in call_targets
    assert "Helper" in call_targets
    # Ensure direct per-file extraction emits no raw_calls for Scala stdlib constructors.
    per_file = gx.extract_scala(caller_file)
    raw_callees = {rc.get("callee") for rc in per_file.get("raw_calls", [])}
    for std_name in ("List", "Try", "Some", "Option", "Seq", "Vector", "Left", "Right", "Future", "Success", "Failure"):
        assert std_name not in raw_callees

