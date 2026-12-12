"""Wave 2 W2.5 tests: Architecture Delta, real package boundaries, AI labels sync ([MIN-P2a]), git-show fallback."""
from __future__ import annotations

import subprocess
import time

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link, build_view
from nexgraph_engine.analysis.arch.delta import (
    arch_delta_for_project,
    compute_arch_delta,
    persist_arch_snapshot,
)
from nexgraph_engine.analysis.arch.map import build_map
from nexgraph_engine.core.ids import file_node_id, membership_signature, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _git(root, *args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()


def test_compute_arch_delta_reverse_and_cycle_links():
    base = ArchView(
        parent=None,
        blocks=[
            Block("dir:api", "api", "directory", 3, 10, True),
            Block("dir:core", "core", "directory", 4, 20, True),
            Block("dir:legacy", "legacy", "directory", 1, 2, True),
        ],
        links=[Link("dir:api", "dir:core", 4, {"IMPORTS": 4})],
        commit_sha="a" * 40,
    )
    head = ArchView(
        parent=None,
        blocks=[
            Block("dir:api", "api", "directory", 4, 14, True),
            Block("dir:core", "core", "directory", 4, 20, True),
            Block("dir:billing", "billing", "directory", 2, 8, True),
        ],
        links=[
            Link("dir:api", "dir:core", 6, {"IMPORTS": 6}),
            Link("dir:core", "dir:api", 1, {"IMPORTS": 1}),  # reverse + cycle!
            Link("dir:api", "dir:billing", 2, {"CALLS": 2}),
        ],
        commit_sha="b" * 40,
    )

    delta = compute_arch_delta(base, head)
    assert [b["id"] for b in delta.added_blocks] == ["dir:billing"]
    assert [b["id"] for b in delta.removed_blocks] == ["dir:legacy"]
    assert len(delta.changed_blocks) == 1
    assert delta.changed_blocks[0]["id"] == "dir:api"
    assert delta.changed_blocks[0]["old_size"] == 3 and delta.changed_blocks[0]["new_size"] == 4

    assert len(delta.new_reverse_links) == 1
    assert delta.new_reverse_links[0]["from"] == "dir:core"
    assert delta.new_reverse_links[0]["to"] == "dir:api"
    assert delta.new_cycle_link is True
    assert any(l["from"] == "dir:core" and l["to"] == "dir:api" for l in delta.new_cycle_links)
    assert delta.changed_links[0]["delta"] == 2


def test_package_boundaries_and_ai_community_labels_sync(tmp_path):
    root = tmp_path / "monorepo"
    (root / "apps" / "api").mkdir(parents=True)
    (root / "packages" / "shared").mkdir(parents=True)
    (root / "apps" / "api" / "package.json").write_text('{"name": "@acme/api"}', encoding="utf-8")
    (root / "packages" / "shared" / "package.json").write_text('{"name": "@acme/shared"}', encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("mono", False, project_id="00000000-0000-0000-0000-000000000030")
    run_id = store.begin_run(files_total=3)
    files = ["apps/api/server.ts", "apps/api/routes.ts", "packages/shared/util.ts"]
    for idx, rel in enumerate(files):
        store.add_file(run_id, FileRec(rel, "typescript", 100, 1, f"{idx}" * 64))
    store.add_nodes([
        Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel) for rel in files
    ] + [
        Node(node_id("apps/api/server.ts", "start", NodeKind.FUNCTION), NodeKind.FUNCTION, "start", "start", file="apps/api/server.ts", line_start=1, line_end=5)
    ])
    store.insert_edges([
        Edge(file_node_id("apps/api/server.ts"), file_node_id("packages/shared/util.ts"), EdgeType.IMPORTS, line=1),
    ])
    cid = store.add_community("Cụm quanh server.ts", 0.8, ["apps/api/server.ts", "apps/api/routes.ts"])
    # AI community label recorded in `nhan_cum` syncs into both ArchView and MapView ([MIN-P2a])
    sig = membership_signature(["apps/api/routes.ts", "apps/api/server.ts"])
    conn.execute(
        "INSERT INTO nhan_cum (cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc) VALUES (?, ?, ?, 'llm', ?)",
        (str(cid), "HTTP API Gateway", sig, int(time.time())),
    )
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()

    # Real package boundaries lifted to top-level blocks with package.json names
    view = build_view(store.conn, None, root=root, commit_sha="c" * 40)
    assert view.commit_sha == "c" * 40
    by_id = {b.id: b for b in view.blocks}
    assert by_id["dir:apps/api"].label == "@acme/api"
    assert by_id["dir:apps/api"].kind == "package"
    assert by_id["dir:packages/shared"].label == "@acme/shared"

    # MapView receives synced AI community label (`community_label` + `community_labels`)
    m = build_map(store.conn)
    assert m["community_labels"][str(cid)] == "HTTP API Gateway"
    api_nodes = [n for n in m["nodes"] if n["community"] == cid]
    assert api_nodes and all(n["community_label"] == "HTTP API Gateway" for n in api_nodes)

    # Snapshot cap <= 20 enforced via persist_arch_snapshot
    for i in range(25):
        sha = f"{i:040x}"
        persist_arch_snapshot(store, root, commit_sha=sha, max_keep=20)
    assert len(store.list_arch_snapshots(limit=50)) == 20


def test_git_show_fallback_and_architecture_delta_route(api, tmp_path):
    repo = tmp_path / "gitarch"
    (repo / "api").mkdir(parents=True)
    (repo / "core").mkdir(parents=True)
    (repo / "api" / "handler.py").write_text("from core.util import run\n\ndef handle():\n    return run()\n", encoding="utf-8")
    (repo / "core" / "util.py").write_text("def run():\n    return 1\n", encoding="utf-8")

    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "v1")
    sha1 = _git(repo, "rev-parse", "HEAD")

    # v2 adds reverse link core -> api and a new billing package
    (repo / "core" / "util.py").write_text("from api.handler import handle\n\ndef run():\n    return handle()\n", encoding="utf-8")
    (repo / "billing").mkdir()
    (repo / "billing" / "pay.py").write_text("def charge():\n    return True\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "v2")
    sha2 = _git(repo, "rev-parse", "HEAD")

    proj = api.open(repo)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"

    r = api.get(f"/v1/projects/{pid}/architecture/delta", params={"base": sha1, "head": sha2})
    assert r.status_code == 200
    body = r.json()
    assert body["base_commit"] == sha1
    assert body["head_commit"] == sha2
    assert body["base_source"] == "git_show"
    assert any(b["id"] == "dir:billing" for b in body["added_blocks"])
    assert body["new_cycle_link"] is True
    assert any(l["from"] == "dir:core" and l["to"] == "dir:api" for l in body["new_reverse_links"])

    # Direct helper call with saved snapshot overrides git_show
    services = api.app.state.services
    info = services.registry.get(pid)
    conn = open_graph_db(info.graph_db)
    store = GraphStore(conn)
    persist_arch_snapshot(store, repo, commit_sha=sha2)
    res_snap = arch_delta_for_project(store, repo, base=sha1, head=sha2)
    assert res_snap["head_source"] == "snapshot"
    conn.close()
