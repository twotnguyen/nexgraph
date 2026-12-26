"""Regression tests for Phase 2 Wave 2 E4a fixes across arch, c4, overview, stack, infra, and screens."""
from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path

from nexgraph_engine.analysis.arch.arch_rules import _infer_layer
from nexgraph_engine.analysis.arch.atlas import _atlas_node_role
from nexgraph_engine.analysis.arch.builder import build_view, detect_package_roots
from nexgraph_engine.analysis.arch.communities import file_graph
from nexgraph_engine.analysis.arch.coupling_m3 import compute_coupling_report
from nexgraph_engine.analysis.arch.cycles import analyze_cycles
from nexgraph_engine.analysis.arch.delta import build_view_from_git
from nexgraph_engine.analysis.arch.map import _strip_dot_slash, build_hyperedge_layer
from nexgraph_engine.analysis.arch.metrics_m3 import compute_role_metrics, simulate_hide_node
from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.c4 import build_c4
from nexgraph_engine.analysis.infra.scanner import build_deployment_view, build_infra_config
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.screens.builder import component_tree, list_screens, state_management
from nexgraph_engine.analysis.screens.design_tokens import extract_design_tokens
from nexgraph_engine.analysis.stack.analyzer import build_tech_stack, categorize_package
from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _git(root: Path, *args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()


# ---------------------------------------------------------------------------
# 1. Screens & Design Tokens
# ---------------------------------------------------------------------------


def test_state_management_ignores_non_ui_comments_and_local_svelte_runes(tmp_path: Path, index_project) -> None:
    root = tmp_path / "polyglot_state"
    _write(root, "package.json", json.dumps({"dependencies": {"solid-js": "^1.9.0", "svelte": "^5.0.0"}}))
    # Non-UI files that happen to mention store helpers
    _write(root, "crates/core/src/lib.rs", "pub fn createStore() -> i32 { 1 }\npub fn useStore() -> i32 { 2 }\n")
    _write(root, "scripts/helper.py", "def createStore():\n    return {}\n")
    # Commented-out store call in TS
    _write(root, "src/utils/notes.ts", "// const fake = createStore({ a: 1 });\n/* defineStore('ghost', {}) */\nexport const x = 1;\n")
    # Local component rune in .svelte (must NOT be flagged as global store)
    _write(root, "src/components/Counter.svelte", "<script>\nlet count = $state(0);\n</script>\n<button>{count}</button>\n")
    # Real Svelte 5 exported rune store in .svelte.ts
    _write(root, "src/stores/theme.svelte.ts", "export const themeState = $state({ dark: true });\n")
    # Real SolidJS store
    _write(
        root,
        "src/stores/userStore.ts",
        "import { createStore } from 'solid-js/store';\nexport const [userStore, setUserStore] = createStore({ name: 'Ada' });\n",
    )
    _write(
        root,
        "src/routes/profile.tsx",
        "import { userStore } from '../stores/userStore';\nexport default function Profile() { return <div>{userStore.name}</div>; }\n",
    )

    store, _, _ = index_project(root)
    res = state_management(store, root)
    stores = res["stores"]
    store_files = {s["file"] for s in stores}
    store_names = {s["name"] for s in stores}

    assert "crates/core/src/lib.rs" not in store_files
    assert "scripts/helper.py" not in store_files
    assert "src/utils/notes.ts" not in store_files
    assert "src/components/Counter.svelte" not in store_files
    assert "src/stores/theme.svelte.ts" in store_files
    assert "src/stores/userStore.ts" in store_files
    assert "themeState" in store_names
    assert "userStore" in store_names


def test_screens_filters_generics_navigate_props_and_detects_solid_astro(tmp_path: Path, index_project) -> None:
    root = tmp_path / "modern_ui"
    _write(
        root,
        "package.json",
        json.dumps({"dependencies": {"react": "^19.0.0", "react-router-dom": "^7.0.0", "astro": "^5.0.0"}}),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "import { Routes, Route, Navigate } from 'react-router-dom';\n"
            "import { Dashboard } from './pages/Dashboard';\n"
            "export function App() {\n"
            "  return (\n"
            "    <Routes>\n"
            "      <Route element={<Dashboard />} path=\"/dashboard\" />\n"
            "      <Route path=\"/old\" element={<Navigate to=\"/dashboard\" />} />\n"
            "    </Routes>\n"
            "  );\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/pages/Dashboard.tsx",
        (
            "import { useState } from 'react';\n"
            "import { Link } from 'react-router-dom';\n"
            "export interface DashboardProps { id: string; }\n"
            "export function Dashboard(props: DashboardProps) {\n"
            "  const [user] = useState<UserProfile | null>(null);\n"
            "  const list = Array<OrderRecord>();\n"
            "  return <div><Link to=\"/settings\">A</Link><Link to=\"/settings\">B</Link></div>;\n"
            "}\n"
        ),
    )
    _write(root, "src/pages/Settings.tsx", "export function Settings() { return <section>Settings</section>; }\n")
    _write(root, "src/pages/about.astro", "---\nconst title = 'About';\n---\n<main><h1>{title}</h1></main>\n")

    store, _, _ = index_project(root)
    res = list_screens(store, root)
    screens = res["screens"]
    screen_names = {s["name"] for s in screens}

    assert "Dashboard" in screen_names
    assert "Navigate" not in screen_names
    assert "DashboardProps" not in screen_names
    assert any(s["file"] == "src/pages/about.astro" for s in screens)

    # React TSX screens must not be mislabeled as Vue Router
    for s in screens:
        if s["file"].endswith(".tsx"):
            assert s["framework"] != "Vue Router"

    # Generic type parameters must not appear as JSX widgets in component tree,
    # and duplicate nav targets are deduplicated.
    dash = next(s for s in screens if s["name"] == "Dashboard")
    nav_ids = [t["id"] for t in dash["navigates_to"]]
    assert len(nav_ids) == len(set(nav_ids))

    tree = component_tree(store, root)
    tree_names = {n["name"] for n in tree["flat_items"]}
    assert "UserProfile" not in tree_names
    assert "OrderRecord" not in tree_names


def test_screens_preserves_blade_erb_and_swift_viewcontroller(tmp_path: Path) -> None:
    root = tmp_path / "poly_ui_screens"
    _write(root, "resources/views/orders/index.blade.php", "<h1>Orders</h1>\n")
    _write(root, "app/views/orders/show.html.erb", "<h1>Order</h1>\n")
    _write(root, "Sources/OrderSummaryViewController.swift", "class OrderSummaryViewController: UIViewController {}\n")

    conn = open_graph_db(tmp_path / "poly_ui.db")
    try:
        store = GraphStore(conn)
        store.init_project("poly-ui", False, project_id="00000000-0000-0000-0000-000000000499")
        rid = store.begin_run(files_total=3)
        store.add_file(rid, FileRec("resources/views/orders/index.blade.php", "php", 20, 1, "a" * 64))
        store.add_file(rid, FileRec("app/views/orders/show.html.erb", "ruby", 20, 1, "b" * 64))
        store.add_file(rid, FileRec("Sources/OrderSummaryViewController.swift", "swift", 55, 1, "c" * 64))
        store.add_nodes([
            Node(file_node_id("resources/views/orders/index.blade.php"), NodeKind.FILE, "index.blade.php", "resources/views/orders/index.blade.php", file="resources/views/orders/index.blade.php"),
            Node(node_id("resources/views/orders/index.blade.php", "orders.index", NodeKind.SCREEN), NodeKind.SCREEN, "orders/index", "orders.index", file="resources/views/orders/index.blade.php", line_start=1, line_end=1, signature="framework=Laravel Blade"),
            Node(file_node_id("app/views/orders/show.html.erb"), NodeKind.FILE, "show.html.erb", "app/views/orders/show.html.erb", file="app/views/orders/show.html.erb"),
            Node(node_id("app/views/orders/show.html.erb", "orders/show", NodeKind.SCREEN), NodeKind.SCREEN, "orders/show", "orders/show", file="app/views/orders/show.html.erb", line_start=1, line_end=1, signature="framework=Rails ERB"),
            Node(file_node_id("Sources/OrderSummaryViewController.swift"), NodeKind.FILE, "OrderSummaryViewController.swift", "Sources/OrderSummaryViewController.swift", file="Sources/OrderSummaryViewController.swift"),
            Node(node_id("Sources/OrderSummaryViewController.swift", "OrderSummaryViewController", NodeKind.SCREEN), NodeKind.SCREEN, "OrderSummaryViewController", "OrderSummaryViewController", file="Sources/OrderSummaryViewController.swift", line_start=1, line_end=1),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        sc = list_screens(store, root)
        names = {s["name"] for s in sc["screens"]}
        assert "orders/index" in names
        assert "orders/show" in names
        assert "OrderSummaryViewController" in names

        ov = build_overview(store, root, lang="en")
        assert ov["metrics"]["screens"] == 3
    finally:
        conn.close()


def test_design_tokens_tailwind_v4_theme_and_utility_usages(tmp_path: Path, index_project) -> None:
    root = tmp_path / "tw4_app"
    _write(
        root,
        "src/styles/theme.css",
        (
            "@import 'tailwindcss';\n"
            "@theme {\n"
            "  --color-brand-primary: #2563eb;\n"
            "  --radius-card: 0.75rem;\n"
            "}\n"
            "@theme inline {\n"
            "  --font-sans: Inter, sans-serif;\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/App.tsx",
        (
            "export function App() {\n"
            "  return <div className=\"bg-brand-primary rounded-card font-sans\">Hi</div>;\n"
            "}\n"
        ),
    )

    store, _, _ = index_project(root)
    res = extract_design_tokens(store, root)
    by_name = {t["name"]: t for t in res["tokens"]}

    assert "--color-brand-primary" in by_name
    assert "--radius-card" in by_name
    assert "--font-sans" in by_name
    assert len(by_name["--color-brand-primary"]["usages"]) >= 1
    assert len(by_name["--radius-card"]["usages"]) >= 1
    assert len(by_name["--font-sans"]["usages"]) >= 1


# ---------------------------------------------------------------------------
# 2. Tech Stack
# ---------------------------------------------------------------------------


def test_stack_categorize_package_token_boundaries_and_modern_ecosystems() -> None:
    # No false substring hits
    assert categorize_package("nuitka") != "ui"
    assert categorize_package("uuid") != "ui"
    assert categorize_package("@bufbuild/protobuf") != "ui"
    assert categorize_package("class-variance-authority") != "security_auth"
    assert categorize_package("storage") != "ai_ml"

    # Modern ecosystems properly categorized
    assert categorize_package("kuzu") == "orm_db"
    assert categorize_package("neo4j") == "orm_db"
    assert categorize_package("falkordb") == "orm_db"
    assert categorize_package("solid-js") == "ui"
    assert categorize_package("astro") == "ui"
    assert categorize_package("hono") == "web"
    assert categorize_package("bun") == "build_cli"
    assert categorize_package("@biomejs/biome") == "build_cli"
    assert categorize_package("google-genai") == "ai_ml"
    assert categorize_package("@ai-sdk/openai") == "ai_ml"
    assert categorize_package("fastembed") == "ai_ml"


def test_stack_rust_crate_usage_linear_and_cancellable(tmp_path: Path, index_project) -> None:
    root = tmp_path / "big_rust"
    deps_lines = "\n".join(f'crate_{i} = "1.0"' for i in range(120))
    _write(root, "Cargo.toml", f'[package]\nname = "big"\nversion = "0.1.0"\n\n[dependencies]\n{deps_lines}\n')
    _write(root, "src/main.rs", "use crate_0::run;\nfn main() { let _ = crate_1::ok(); }\n")

    store, _, _ = index_project(root)
    t0 = time.monotonic()
    res = build_tech_stack(store, root)
    elapsed = time.monotonic() - t0
    assert elapsed < 5.0
    used = {d["name"]: d["import_files_count"] for d in res["dependencies"]}
    assert used.get("crate_0", 0) >= 1
    assert used.get("crate_1", 0) >= 1

    ev = threading.Event()
    ev.set()
    cancelled = build_tech_stack(store, root, cancel_event=ev)
    assert "dependencies" in cancelled


def test_stack_workspace_dedup_and_canonical_deprecation_node_id(tmp_path: Path, index_project) -> None:
    root = tmp_path / "ws_stack"
    _write(
        root,
        "package.json",
        json.dumps({"name": "root-ws", "workspaces": ["packages/*"], "dependencies": {"zod": "^3.23.0"}}),
    )
    _write(
        root,
        "packages/shared/package.json",
        json.dumps({"name": "@acme/shared", "version": "1.0.0", "dependencies": {"zod": "^3.23.0"}}),
    )
    _write(root, "packages/shared/index.ts", "import { z } from 'zod';\nexport const schema = z.string();\n")
    _write(
        root,
        "packages/app/package.json",
        json.dumps({"name": "@acme/app", "dependencies": {"@acme/shared": "workspace:*", "moment": "^2.29.4"}}),
    )
    _write(
        root,
        "packages/app/main.ts",
        (
            "import moment from 'moment';\n"
            "import { schema } from '../shared/index';\n"
            "export function legacyRun() { return [moment(), schema]; }\n"
        ),
    )

    store, _, _ = index_project(root)
    res = build_tech_stack(store, root, sections=["deprecations"])

    # Deduplicated across root package.json and packages/shared/package.json
    zod_entries = [d for d in res["dependencies"] if d["name"] == "zod"]
    assert len(zod_entries) == 1
    assert len(zod_entries[0].get("manifest_files", [])) == 2

    # Workspace package imported via resolved file edge must NOT be flagged unused in Hold ring
    hold_names = {d["name"] for d in res["radar"]["Hold"]}
    assert "@acme/shared" not in hold_names

    # Deprecation notice caller node_id must be canonical id_nut (never raw integer ma_nut)
    notices = res.get("deprecations", [])
    assert notices
    callers = [c for n in notices for c in n.get("affected_callers", [])]
    assert callers
    for c in callers:
        assert c["node_id"] is not None and not str(c["node_id"]).isdigit()


# ---------------------------------------------------------------------------
# 3. Overview Profile
# ---------------------------------------------------------------------------


def test_overview_single_entrypoint_scan_project_types_and_virtual_filter(
    tmp_path: Path, index_project, monkeypatch
) -> None:
    import nexgraph_engine.analysis.overview.profile as profile_mod

    # 1. Docs-only project -> project_type == "docs"
    docs_root = tmp_path / "docs_only"
    _write(docs_root, "README.md", "# Docs Repo\n\nArchitecture guide.\n")
    _write(docs_root, "docs/design.md", "# Design\n\nNotes.\n")
    docs_store, _, _ = index_project(docs_root)
    docs_ov = build_overview(docs_store, docs_root, lang="en")
    assert docs_ov["identity"]["project_type"] == "docs"

    # 2. Fullstack project + single detect_entry_points call + nguon:// exclusion + SourcePolicy propagation
    fs_root = tmp_path / "fullstack_app"
    _write(fs_root, "package.json", json.dumps({"dependencies": {"react": "^19.0.0", "express": "^4.19.0"}}))
    _write(fs_root, "src/server/app.ts", "import express from 'express';\nconst app = express();\napp.get('/api/ping', (req, res) => res.json({ ok: true }));\n")
    _write(fs_root, "src/web/Home.tsx", "export function Home() { return <main>Home</main>; }\n")
    _write(fs_root, "secrets/private.ts", "export function _unused_secret() { return 42; }\n")
    _write(fs_root, ".gitignore", "secrets/\n")

    store, _, _ = index_project(fs_root)
    # Inject virtual file `nguon://config_keys` and non-UI screen node in `.rs` to verify exclusion
    rid = store.begin_run(files_total=2)
    store.add_file(rid, FileRec("nguon://config_keys", "config", 10, 1, "a" * 64))
    store.add_file(rid, FileRec("native/lib.rs", "rust", 20, 2, "b" * 64))
    store.add_nodes([
        Node(file_node_id("nguon://config_keys"), NodeKind.FILE, "config_keys", "nguon://config_keys", file="nguon://config_keys"),
        Node(file_node_id("native/lib.rs"), NodeKind.FILE, "lib.rs", "native/lib.rs", file="native/lib.rs"),
        Node(node_id("native/lib.rs", "FakeScreen", NodeKind.SCREEN), NodeKind.SCREEN, "FakeScreen", "FakeScreen", file="native/lib.rs", line_start=1, line_end=1),
    ])
    store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
    store.commit()

    calls = 0
    orig_detect = profile_mod.detect_entry_points

    def _counting_detect(*args, **kwargs):
        nonlocal calls
        calls += 1
        return orig_detect(*args, **kwargs)

    monkeypatch.setattr(profile_mod, "detect_entry_points", _counting_detect)

    policy = SourcePolicy(fs_root, store.last_exclude())
    ov = build_overview(store, fs_root, keep_file=policy.allows, lang="en")
    assert calls == 1
    assert ov["identity"]["project_type"] == "fullstack"
    assert ov["metrics"]["screens"] == 0  # non-UI .rs screen excluded
    assert all(ev["file"] != "nguon://config_keys" for ev in ov["evidence"])


# ---------------------------------------------------------------------------
# 4. Architecture modules (pattern, builder, cycles, communities, coupling, metrics, map, atlas, rules, delta)
# ---------------------------------------------------------------------------


def test_arch_pattern_token_matching_layer_scoping_and_no_backend_mvvm(tmp_path: Path, index_project) -> None:
    root = tmp_path / "py_backend"
    _write(root, "pyproject.toml", '[project]\nname = "py-backend"\ndependencies = ["fastapi>=0.115"]\n')
    # devDependencies-only UI package must NOT make a Python backend look like MVVM
    _write(root, "package.json", json.dumps({"name": "tools", "devDependencies": {"react": "^19.0.0", "zustand": "^5.0.0"}}))
    _write(root, "src/reports/structure_report.py", "def build_report():\n    return {}\n")
    _write(root, "src/adapters/llm_api/openai.py", "def call_llm():\n    return 'ok'\n")
    _write(root, "src/providers/ollama.py", "def embed():\n    return [0.1]\n")
    _write(root, "src/api/routes.py", "from src.providers.ollama import embed\ndef handle():\n    return embed()\n")

    store, _, _ = index_project(root)
    pat = detect_arch_pattern(store, root, lang="en")
    assert pat["primary_id"] != "mvvm"

    file_layers = {
        f: layer["role"]
        for layer in pat["layers"]
        for f in layer["sample_paths"]
    }
    assert file_layers.get("src/reports/structure_report.py") != "data"
    assert file_layers.get("src/adapters/llm_api/openai.py") == "infrastructure"
    assert file_layers.get("src/providers/ollama.py") != "state"

    # Also verify token-boundary role helpers in atlas and arch_rules
    assert _atlas_node_role("structure_report.py", "structure_report.py", 1, 1) != "data"
    assert _infer_layer("file:src/reports/structure_report.py", "structure_report.py") != "data"


def test_arch_builder_rust_go_package_roots_and_virtual_exclusion(tmp_path: Path) -> None:
    root = tmp_path / "rust_ws"
    _write(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core", "crates/cli"]\n')
    _write(root, "crates/core/Cargo.toml", '[package]\nname = "acme-core"\nversion = "0.1.0"\n')
    _write(root, "crates/cli/Cargo.toml", '[package]\nname = "acme-cli"\nversion = "0.1.0"\n')
    _write(root, "services/gw/go.mod", "module github.com/acme/gw\ngo 1.22\n")

    pkg_roots = detect_package_roots(
        ["crates/core/src/lib.rs", "crates/cli/src/main.rs", "services/gw/main.go"],
        root,
    )
    assert pkg_roots["crates/core"] == "acme-core"
    assert pkg_roots["crates/cli"] == "acme-cli"
    assert pkg_roots["services/gw"] == "gw"

    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("rust-ws", False, project_id="00000000-0000-0000-0000-000000000401")
        rid = store.begin_run(files_total=3)
        store.add_file(rid, FileRec("crates/core/src/lib.rs", "rust", 50, 3, "a" * 64))
        store.add_file(rid, FileRec("crates/cli/src/main.rs", "rust", 50, 3, "b" * 64))
        store.add_file(rid, FileRec("nguon://config_keys", "config", 10, 1, "c" * 64))
        store.add_nodes([
            Node(file_node_id("crates/core/src/lib.rs"), NodeKind.FILE, "lib.rs", "crates/core/src/lib.rs", file="crates/core/src/lib.rs"),
            Node(file_node_id("crates/cli/src/main.rs"), NodeKind.FILE, "main.rs", "crates/cli/src/main.rs", file="crates/cli/src/main.rs"),
            Node(file_node_id("nguon://config_keys"), NodeKind.FILE, "config_keys", "nguon://config_keys", file="nguon://config_keys"),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=3, files_total=3)
        store.commit()

        view = build_view(conn, None, root=root)
        block_ids = {b.id for b in view.blocks}
        assert "dir:crates/core" in block_ids
        assert "dir:crates/cli" in block_ids
        assert all("nguon://" not in b.id for b in view.blocks)
    finally:
        conn.close()


def test_arch_cycles_mixed_type_import_is_runtime_and_excludes_tests(tmp_path: Path) -> None:
    root = tmp_path / "cycles_ts"
    # Mixed type + value import -> MUST be runtime!
    _write(root, "src/a.ts", "import { type Foo, bar } from './b';\nexport const a = bar();\n")
    _write(root, "src/b.ts", "import { a } from './a';\nexport interface Foo { x: number; }\nexport function bar() { return a; }\n")
    # Pure multi-line type-only cycle -> MUST be type_only!
    _write(root, "src/t1.ts", "import {\n  type T2,\n} from './t2';\nexport interface T1 { ref?: T2; }\n")
    _write(root, "src/t2.ts", "import {\n  type T1,\n} from './t1';\nexport interface T2 { ref?: T1; }\n")
    # Test-only cycle
    _write(root, "tests/test_x.py", "import tests.test_y\n")
    _write(root, "tests/test_y.py", "import tests.test_x\n")

    conn = open_graph_db(tmp_path / "cycles.db")
    try:
        store = GraphStore(conn)
        store.init_project("cycles", False, project_id="00000000-0000-0000-0000-000000000402")
        files = [
            ("src/a.ts", "typescript", False),
            ("src/b.ts", "typescript", False),
            ("src/t1.ts", "typescript", False),
            ("src/t2.ts", "typescript", False),
            ("tests/test_x.py", "python", True),
            ("tests/test_y.py", "python", True),
        ]
        rid = store.begin_run(files_total=len(files))
        for idx, (rel, lang, is_t) in enumerate(files):
            store.add_file(rid, FileRec(rel, lang, 100, 3, f"{idx:02d}" * 32, is_test=is_t))
        store.add_nodes([
            Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel, is_test=is_t)
            for rel, _, is_t in files
        ])
        store.insert_edges([
            Edge(file_node_id("src/a.ts"), file_node_id("src/b.ts"), EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(file_node_id("src/b.ts"), file_node_id("src/a.ts"), EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(file_node_id("src/t1.ts"), file_node_id("src/t2.ts"), EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(file_node_id("src/t2.ts"), file_node_id("src/t1.ts"), EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(file_node_id("tests/test_x.py"), file_node_id("tests/test_y.py"), EdgeType.IMPORTS, subtype="runtime", line=1),
            Edge(file_node_id("tests/test_y.py"), file_node_id("tests/test_x.py"), EdgeType.IMPORTS, subtype="runtime", line=1),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=len(files), files_total=len(files))
        store.commit()

        rep_default = analyze_cycles(conn, root=root)
        by_files = {frozenset(c["files"]): c for c in rep_default["cycles"]}
        assert frozenset({"src/a.ts", "src/b.ts"}) in by_files
        ab_kinds = {e["dependency_kind"] for e in by_files[frozenset({"src/a.ts", "src/b.ts"})]["edges"]}
        assert "runtime" in ab_kinds and "type_only" not in ab_kinds
        assert frozenset({"src/t1.ts", "src/t2.ts"}) in by_files
        t12_kinds = {e["dependency_kind"] for e in by_files[frozenset({"src/t1.ts", "src/t2.ts"})]["edges"]}
        assert t12_kinds == {"type_only"}
        assert frozenset({"tests/test_x.py", "tests/test_y.py"}) not in by_files

        rep_with_tests = analyze_cycles(conn, root=root, include_tests=True)
        by_files_all = {frozenset(c["files"]): c for c in rep_with_tests["cycles"]}
        assert frozenset({"tests/test_x.py", "tests/test_y.py"}) in by_files_all
    finally:
        conn.close()


def test_arch_communities_coupling_metrics_and_map_fixes(tmp_path: Path) -> None:
    conn = open_graph_db(tmp_path / "arch_core.db")
    try:
        store = GraphStore(conn)
        store.init_project("arch-core", False, project_id="00000000-0000-0000-0000-000000000403")
        rid = store.begin_run(files_total=6)
        store.add_file(rid, FileRec("mod_a/a.py", "python", 100, 10, "a" * 64))
        store.add_file(rid, FileRec("mod_b/b.py", "python", 100, 10, "b" * 64))
        store.add_file(rid, FileRec("mod_c/c.py", "python", 100, 10, "c" * 64))
        store.add_file(rid, FileRec("tests/test_a.py", "python", 50, 5, "d" * 64, is_test=True))
        store.add_file(rid, FileRec(EXTERNAL_FILE, "external", 0, 0, "e" * 64))
        store.add_file(rid, FileRec("nguon://config_keys", "config", 0, 0, "f" * 64))

        store.add_nodes([
            Node(file_node_id("mod_a/a.py"), NodeKind.FILE, "a.py", "mod_a/a.py", file="mod_a/a.py"),
            Node(file_node_id("mod_b/b.py"), NodeKind.FILE, "b.py", "mod_b/b.py", file="mod_b/b.py"),
            Node(file_node_id("mod_c/c.py"), NodeKind.FILE, "c.py", "mod_c/c.py", file="mod_c/c.py"),
            Node(file_node_id("tests/test_a.py"), NodeKind.FILE, "test_a.py", "tests/test_a.py", file="tests/test_a.py", is_test=True),
            Node(file_node_id(EXTERNAL_FILE), NodeKind.FILE, "external", EXTERNAL_FILE, file=EXTERNAL_FILE),
            Node(file_node_id("nguon://config_keys"), NodeKind.FILE, "config_keys", "nguon://config_keys", file="nguon://config_keys"),
            # mod_a: concrete IDGenerator (NOT interface!) + 5 functions -> A == 0.0
            Node(node_id("mod_a/a.py", "IDGenerator", NodeKind.CLASS), NodeKind.CLASS, "IDGenerator", "IDGenerator", file="mod_a/a.py", line_start=1, line_end=5),
            *[
                Node(node_id("mod_a/a.py", f"fn_{i}", NodeKind.FUNCTION), NodeKind.FUNCTION, f"fn_{i}", f"fn_{i}", file="mod_a/a.py", line_start=10 + i, line_end=11 + i)
                for i in range(5)
            ],
            # mod_b: 1 interface IRepository + 1 concrete SqlRepo + 8 functions -> A == 0.5
            Node(node_id("mod_b/b.py", "IRepository", NodeKind.CLASS), NodeKind.CLASS, "IRepository", "IRepository", file="mod_b/b.py", line_start=1, line_end=5),
            Node(node_id("mod_b/b.py", "SqlRepo", NodeKind.CLASS), NodeKind.CLASS, "SqlRepo", "SqlRepo", file="mod_b/b.py", line_start=6, line_end=10),
            *[
                Node(node_id("mod_b/b.py", f"helper_{i}", NodeKind.FUNCTION), NodeKind.FUNCTION, f"helper_{i}", f"helper_{i}", file="mod_b/b.py", line_start=12 + i, line_end=13 + i)
                for i in range(8)
            ],
        ])
        # Bridge edge mod_a/a.py -> mod_b/b.py with BOTH IMPORTS and CALLS (multiplicity 2!)
        store.insert_edges([
            Edge(file_node_id("mod_a/a.py"), file_node_id("mod_b/b.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("mod_a/a.py"), file_node_id("mod_b/b.py"), EdgeType.CALLS, line=2),
            Edge(file_node_id("mod_b/b.py"), file_node_id("mod_c/c.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("tests/test_a.py"), file_node_id("mod_a/a.py"), EdgeType.IMPORTS, line=1),
            Edge(file_node_id("mod_a/a.py"), file_node_id(EXTERNAL_FILE), EdgeType.IMPORTS, line=3),
        ])
        store.set_run_state(rid, "hoan_tat", files_done=6, files_total=6)
        store.commit()

        # 1. Communities file_graph excludes external, virtual, and tests
        fg = file_graph(conn)
        assert EXTERNAL_FILE not in fg
        assert "nguon://config_keys" not in fg
        assert "tests/test_a.py" not in fg
        assert {"mod_a/a.py", "mod_b/b.py", "mod_c/c.py"} <= set(fg.nodes)

        # 2. Coupling abstractness uses type denominator & excludes IDGenerator false positive
        coup = compute_coupling_report(conn, scope="module")
        by_mod = {m["id"]: m for m in coup["modules"]}
        assert by_mod["mod_a"]["abstractness"] == 0.0
        assert by_mod["mod_b"]["abstractness"] == 0.5

        # 3. Metrics: multi-edge bridge still detected, virtual excluded, map_node_id aligned
        br = compute_role_metrics(conn, metric="bridge", scope="file")
        assert all("nguon://" not in n["node_id"] for n in br["nodes"])
        pairs = {(e["source"], e["target"]) for e in br["bridges"] if e["is_bridge"]}
        assert ("mod_a/a.py", "mod_b/b.py") in pairs
        node_a = next(n for n in br["nodes"] if n["node_id"] == "mod_a/a.py")
        assert node_a["map_node_id"] == "file:mod_a/a.py"

        # simulate_hide_node accepts Map's `file:` prefix seamlessly
        sim = simulate_hide_node(conn, "file:mod_b/b.py", scope="file")
        assert sim["hidden_node_ids"] == ["mod_b/b.py"]
        assert sim["components_after"] > sim["components_before"]

        # 4. Map `_strip_dot_slash` preserves dotfiles and rejects traversal
        assert _strip_dot_slash("./.env") == ".env"
        assert _strip_dot_slash("./.github/workflows/ci.yml") == ".github/workflows/ci.yml"
        assert _strip_dot_slash("../etc/passwd") is None
        assert _strip_dot_slash("/abs/path") is None

        # Hyperedge hull carries projected_node_ids
        hl = build_hyperedge_layer(conn, projection="file")
        assert "hulls" in hl
    finally:
        conn.close()


def test_arch_delta_keep_file_and_go_rust_imports(tmp_path: Path) -> None:
    repo = tmp_path / "poly_git"
    _write(repo, "api/handler.go", 'package api\n\nimport (\n\t"example.com/acme/core"\n)\n\nfunc Handle() { core.Run() }\n')
    _write(repo, "core/run.go", "package core\n\nfunc Run() {}\n")
    _write(repo, "rustapp/src/main.rs", "use crate::engine::exec;\nfn main() { exec(); }\n")
    _write(repo, "rustapp/src/engine.rs", "pub fn exec() {}\n")
    _write(repo, "secret/key.py", "TOKEN = 'hidden'\n")

    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "init")
    sha = _git(repo, "rev-parse", "HEAD")

    view, resolved = build_view_from_git(
        repo,
        sha,
        scope_mode="files",
        keep_file=lambda rel: not rel.startswith("secret/"),
    )
    assert resolved == sha
    assert view is not None
    block_ids = {b.id for b in view.blocks}
    assert "file:secret/key.py" not in block_ids
    links = {(l.source, l.target) for l in view.links}
    assert ("file:api/handler.go", "file:core/run.go") in links
    assert ("file:rustapp/src/main.rs", "file:rustapp/src/engine.rs") in links


# ---------------------------------------------------------------------------
# 5. C4 Architecture Model
# ---------------------------------------------------------------------------


def test_c4_no_hallucinated_deps_no_admin_from_noderole_and_pure_lib(tmp_path: Path, index_project) -> None:
    root = tmp_path / "graph_lib"
    _write(
        root,
        "pyproject.toml",
        (
            "[project]\n"
            'name = "graph-lib"\n'
            'description = "Embedded graph tool without redis, postgres, or stripe."\n'
            'dependencies = ["kuzu>=0.7", "google-genai>=1.0"]\n'
        ),
    )
    _write(
        root,
        "src/graph_lib/parser.py",
        (
            "def resolve_nodeRole(nodeRole: str, edgeRole: str) -> str:\n"
            "    return f'{nodeRole}:{edgeRole}'\n"
        ),
    )
    _write(
        root,
        "src/graph_lib/query.py",
        "from src.graph_lib.parser import resolve_nodeRole\ndef run():\n    return resolve_nodeRole('a', 'b')\n",
    )

    store, _, _ = index_project(root)
    store.add_community("Cụm quanh parser.py", 0.9, ["src/graph_lib/parser.py", "src/graph_lib/query.py"])
    store.commit()

    c4 = build_c4(store, root, lang="en")
    ctx_nodes = c4["levels"]["context"]["nodes"]
    ext_labels = {n["label"] for n in ctx_nodes if n["kind"] == "external_service"}
    actor_labels = {n["label"] for n in ctx_nodes if n["kind"] == "actor"}
    cont_labels = {n["label"] for n in c4["levels"]["container"]["nodes"] if n["kind"] == "container"}
    comp_labels = {n["label"] for n in c4["levels"]["component"]["nodes"]}

    # Structured pyproject parsing prevents description hallucinations
    assert "Redis" not in ext_labels
    assert "PostgreSQL" not in ext_labels
    assert "Stripe" not in ext_labels
    assert "Kuzu" in ext_labels
    assert "LLM/OpenAI" in ext_labels

    # nodeRole / edgeRole must NOT trigger Admin actor
    assert "Admin" not in actor_labels

    # Pure library must NOT fall back to API Server
    assert "API Server" not in cont_labels
    assert "Library / Core" in cont_labels

    # English locale translates Vietnamese community label
    assert all("Cụm quanh" not in lbl for lbl in comp_labels)
    assert any("Cluster around" in lbl for lbl in comp_labels)


def test_c4_desktop_app_not_mobile(tmp_path: Path, index_project) -> None:
    root = tmp_path / "mac_desktop"
    _write(
        root,
        "Package.swift",
        (
            "// swift-tools-version: 5.9\n"
            "import PackageDescription\n"
            "let package = Package(\n"
            '  name: "MacApp",\n'
            "  platforms: [.macOS(.v14)],\n"
            '  targets: [.executableTarget(name: "MacApp")]\n'
            ")\n"
        ),
    )
    _write(root, "Sources/MacApp/App.swift", "struct MacApp { func run() {} }\n")

    store, _, _ = index_project(root)
    c4 = build_c4(store, root, lang="en")
    cont_ids = {n["id"] for n in c4["levels"]["container"]["nodes"]}
    assert "cont:desktop" in cont_ids
    assert "cont:mobile" not in cont_ids


# ---------------------------------------------------------------------------
# 6. Infra Scanner
# ---------------------------------------------------------------------------


def test_infra_dockerfile_flags_quoted_env_dockerignore_and_hyphen_compose(tmp_path: Path, index_project) -> None:
    root = tmp_path / "infra_fixes"
    _write(root, "Dockerfile.dockerignore", "node_modules/\ndist/\n")
    _write(
        root,
        "Dockerfile-collab",
        (
            "FROM --platform=$BUILDPLATFORM oven/bun:1 AS frontend-builder\n"
            "RUN echo line1 \\\n"
            " && echo line2 \\\n"
            " && echo line3\n"
            'ENV NODE_OPTIONS="--max-old-space-size=4096" APP_MODE=prod\n'
        ),
    )
    _write(
        root,
        "deploy/docker-compose-full.yml",
        (
            "services:\n"
            "  collab:\n"
            "    build: ../services/collab\n"
            "    image: acme/collab:1.0\n"
        ),
    )
    _write(root, "services/collab/main.go", 'package main\nimport "os"\nfunc main() { _, _ = os.LookupEnv("GO_RUNTIME_ENV") }\n')

    store, _, _ = index_project(root)
    cfg = build_infra_config(store, root)

    df_files = {c["file"] for c in cfg["containers"] if c["kind"] == "dockerfile"}
    assert "Dockerfile.dockerignore" not in df_files
    assert "Dockerfile-collab" in df_files

    df = next(c for c in cfg["containers"] if c["file"] == "Dockerfile-collab")
    assert df["images"] == ["oven/bun:1"]
    assert df["depends_on"] == ["frontend-builder"]
    assert "NODE_OPTIONS" in df["env_keys"]
    assert "APP_MODE" in df["env_keys"]
    assert "size" not in df["env_keys"]

    # ENV line number must remain accurate (line 5) after 3-line backslash continuation
    node_opt_ref = next(r for r in cfg["env_refs"] if r["key"] == "NODE_OPTIONS" and r["source_file"] == "Dockerfile-collab")
    assert node_opt_ref["line"] == 5

    # Hyphenated compose + relative `../services/collab` resolved against `deploy/`
    collab_svc = next(c for c in cfg["containers"] if c["kind"] == "compose_service" and c["name"] == "collab")
    assert collab_svc["build_context"] == "services/collab"

    # Go os.LookupEnv detected
    assert any(e["key"] == "GO_RUNTIME_ENV" for e in cfg["env_vars"])


def test_infra_helm_service_non_k8s_yaml_ci_step_lines_and_canonical_entry_id(tmp_path: Path, index_project) -> None:
    root = tmp_path / "infra_helm_ci"
    _write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    _write(root, ".github/ISSUE_TEMPLATE/bug.yml", "name: Bug Report\ndescription: File a bug\n")
    _write(root, "config/settings.yaml", "theme: dark\nretries: 3\n")
    _write(root, "services/api/server.py", "import os\ndef serve():\n    return os.getenv('PROD_API_KEY')\n")
    _write(root, "tests/test_server.py", "import os\ndef test_cfg():\n    return os.getenv('TEST_ONLY_ENV_KEY')\n")

    _write(root, "charts/app/Chart.yaml", "apiVersion: v2\nname: app-chart\nversion: 1.0.0\n")
    _write(
        root,
        "charts/app/values.yaml",
        (
            "image:\n"
            "  repository: acme/api\n"
            "  tag: '2.0'\n"
            "service:\n"
            "  port: 8080\n"
            "env:\n"
            "  HELM_WORKLOAD_KEY: secret_value_never_leak\n"
        ),
    )
    _write(
        root,
        "charts/app/templates/deployment.yaml",
        (
            "apiVersion: apps/v1\n"
            "kind: Deployment\n"
            "metadata:\n"
            "  name: api\n"
            "spec:\n"
            "  template:\n"
            "    spec:\n"
            '      {{- include "app.podTemplate" . | nindent 6 }}\n'
        ),
    )
    _write(
        root,
        "charts/app/templates/service.yaml",
        (
            "apiVersion: v1\n"
            "kind: Service\n"
            "metadata:\n"
            "  name: api-svc\n"
            "spec:\n"
            "  ports:\n"
            "    - port: {{ .Values.service.port }}\n"
        ),
    )
    _write(
        root,
        ".github/workflows/ci.yml",
        (
            "name: CI\n"
            "on: [push]\n"
            "jobs:\n"
            "  build:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: Checkout\n"
            "        uses: actions/checkout@v4\n"
            "      - name: Docker Build\n"
            "        run: docker build -t acme/api:2.0 services/api\n"
        ),
    )

    store, _, _ = index_project(root)
    cfg = build_infra_config(store, root)
    dumped = json.dumps(cfg)
    assert "secret_value_never_leak" not in dumped

    # Non-K8s YAML files excluded from files_detected
    detected = set(cfg["files_detected"])
    assert "pnpm-lock.yaml" not in detected
    assert ".github/ISSUE_TEMPLATE/bug.yml" not in detected
    assert "config/settings.yaml" not in detected

    # Helm Service gets port 8080 and NO workload env_keys; Deployment gets image via podTemplate include & env_keys
    helm_dep = next(c for c in cfg["containers"] if c.get("resource_kind") == "Deployment")
    helm_svc = next(c for c in cfg["containers"] if c.get("resource_kind") == "Service")
    assert "acme/api:2.0" in helm_dep["images"]
    assert "HELM_WORKLOAD_KEY" in helm_dep["env_keys"]
    assert helm_svc["env_keys"] == []
    assert "8080" in helm_svc["ports"]

    # CI steps have distinct per-step line numbers (line 7 and line 9)
    gh = next(p for p in cfg["pipelines"] if p["provider"] == "github_actions")
    steps = gh["jobs"][0]["steps"]
    assert len(steps) == 2
    assert steps[0]["line"] != steps[1]["line"]
    assert steps[0]["line"] == 7
    assert steps[1]["line"] == 9

    # Test file env vars excluded; production env var included
    env_keys = {e["key"] for e in cfg["env_vars"]}
    assert "PROD_API_KEY" in env_keys
    assert "TEST_ONLY_ENV_KEY" not in env_keys

    # Deployment view entry_node_id is canonical id_nut (not raw integer ma_nut)
    dep_view = build_deployment_view(store, root)
    trace = next(t for t in dep_view["entry_traces"] if t["entry_node_id"] is not None)
    assert not str(trace["entry_node_id"]).isdigit()


# ---------------------------------------------------------------------------
# 7. Phase 3C Stack Polish (Scala JVM group usage, underscore prefix tokens, mem0ai alias)
# ---------------------------------------------------------------------------


def test_stack_scala_jvm_group_usage_dateutil_underscore_and_mem0ai_alias(tmp_path: Path) -> None:
    root = tmp_path / "scala_and_py"
    _write(
        root,
        "build.sbt",
        (
            'name := "joern-sample"\n'
            'libraryDependencies ++= Seq(\n'
            '  "io.shiftleft" %% "codepropertygraph" % "1.0.0",\n'
            '  "org.apache.commons" % "commons-io" % "2.15.0",\n'
            ')\n'
        ),
    )
    _write(
        root,
        "src/main/scala/App.scala",
        (
            "import io.shiftleft.codepropertygraph.Cpg\n"
            "import _root_.org.apache.commons.io.{FileUtils, IOUtils}\n"
            "object App { def run(): Unit = () }\n"
        ),
    )
    _write(
        root,
        "pyproject.toml",
        '[project]\nname = "py-mem"\ndependencies = ["python-dateutil>=2.9", "mem0ai>=0.1"]\n',
    )
    _write(root, "app.py", "from dateutil.parser import parse\nimport mem0\n")

    conn = open_graph_db(tmp_path / "stack_3c.db")
    try:
        store = GraphStore(conn)
        store.init_project("scala-py", False, project_id="00000000-0000-0000-0000-000000000498")
        rid = store.begin_run(files_total=2)
        store.add_file(rid, FileRec("src/main/scala/App.scala", "scala", 120, 3, "a" * 64))
        store.add_file(rid, FileRec("app.py", "python", 60, 2, "b" * 64))
        store.add_nodes([
            Node(file_node_id("src/main/scala/App.scala"), NodeKind.FILE, "App.scala", "src/main/scala/App.scala", file="src/main/scala/App.scala"),
            Node(file_node_id("app.py"), NodeKind.FILE, "app.py", "app.py", file="app.py"),
        ])
        # Simulate slugified unresolved Python import refs (`dateutil_parser`, `mem0_memory`)
        app_pk = conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (file_node_id("app.py"),)).fetchone()[0]
        conn.execute(
            "INSERT INTO tham_chieu_chua_phan_giai (ma_nut_nguon, loai_tham_chieu, ten_tham_chieu, dong, cot, trang_thai)"
            " VALUES (?, 'IMPORTS', 'dateutil_parser', 1, 0, 'that_bai')",
            (app_pk,),
        )
        conn.execute(
            "INSERT INTO tham_chieu_chua_phan_giai (ma_nut_nguon, loai_tham_chieu, ten_tham_chieu, dong, cot, trang_thai)"
            " VALUES (?, 'IMPORTS', 'mem0', 2, 0, 'that_bai')",
            (app_pk,),
        )
        store.set_run_state(rid, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        res = build_tech_stack(store, root)
        by_name = {d["name"].lower(): d for d in res["dependencies"]}
        assert by_name["io.shiftleft:codepropertygraph"]["import_files_count"] == 1
        assert "src/main/scala/App.scala" in by_name["io.shiftleft:codepropertygraph"]["importing_files"]
        assert by_name["org.apache.commons:commons-io"]["import_files_count"] == 1
        assert by_name["python-dateutil"]["import_files_count"] == 1
        assert by_name["mem0ai"]["import_files_count"] == 1
    finally:
        conn.close()
