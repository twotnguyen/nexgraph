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


def test_arch_delta_unique_vs_ambiguous_rename_reversal_scope_and_dirty_tree(tmp_path, index_project):
    repo = tmp_path / "delta_m4"
    (repo / "auth").mkdir(parents=True)
    (repo / "core").mkdir(parents=True)
    (repo / "dup").mkdir(parents=True)

    (repo / "auth" / "login.py").write_text(
        "from core.db import query_user\n\ndef authenticate(name):\n    return query_user(name)\n",
        encoding="utf-8",
    )
    (repo / "core" / "db.py").write_text(
        "def query_user(name):\n    return {'user': name}\n",
        encoding="utf-8",
    )
    # Hai tệp giống hệt nhau để kiểm chứng rename không đoán bừa khi trùng lặp
    dup_code = "def identical_helper(v):\n    return v + 1\n"
    (repo / "dup" / "d1.py").write_text(dup_code, encoding="utf-8")
    (repo / "dup" / "d2.py").write_text(dup_code, encoding="utf-8")

    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "base")
    _git(repo, "tag", "v1")
    sha1 = _git(repo, "rev-parse", "HEAD")

    # v2: rename duy nhất auth/login.py -> auth/session.py; đảo cạnh core -> auth; thêm billing/pay.py;
    # xóa cả dup/d1.py và dup/d2.py rồi thêm dup/x1.py và dup/x2.py giống hệt nhau (mơ hồ không duy nhất).
    (repo / "auth" / "login.py").unlink()
    (repo / "auth" / "session.py").write_text(
        "from core.db import query_user\n\ndef authenticate(name):\n    return query_user(name)\n",
        encoding="utf-8",
    )
    (repo / "core" / "db.py").write_text(
        "from auth.session import authenticate\n\ndef query_user(name):\n    return {'user': name}\n",
        encoding="utf-8",
    )
    (repo / "billing").mkdir()
    (repo / "billing" / "pay.py").write_text("def checkout(amount):\n    return amount > 0\n", encoding="utf-8")
    (repo / "dup" / "d1.py").unlink()
    (repo / "dup" / "d2.py").unlink()
    (repo / "dup" / "x1.py").write_text(dup_code, encoding="utf-8")
    (repo / "dup" / "x2.py").write_text(dup_code, encoding="utf-8")

    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "head")
    sha2 = _git(repo, "rev-parse", "HEAD")

    # Tạo sửa đổi chưa commit trên working tree để bảo đảm delta KHÔNG chạm working tree
    dirty_text = "# dirty uncommitted change\n"
    (repo / "billing" / "pay.py").write_text(dirty_text, encoding="utf-8")

    store, _, _ = index_project(repo)
    res = arch_delta_for_project(store, repo, base="v1", head="HEAD")
    assert res["status"] == "ok"
    assert res["comparable"] is True
    assert res["base_sha"] == sha1
    assert res["head_sha"] == sha2
    assert any(l["from"] == "dir:core" and l["to"] == "dir:auth" for l in res["new_reverse_links"])
    assert any(c["capability"] == "cap:payment" and c["status"] == "added" for c in res["capability_changes"])

    # Rename duy nhất được ghép `unique`; các cặp trùng lặp giống hệt nhau bị đánh dấu `ambiguous`
    renames = {(r["old_path"], r["new_path"]): r for r in res["renames"]}
    assert ("auth/login.py", "auth/session.py") in renames
    assert renames[("auth/login.py", "auth/session.py")]["confidence"] == "unique"
    dup_renames = [r for r in res["renames"] if r["old_path"].startswith("dup/")]
    assert dup_renames and all(r["confidence"] == "ambiguous" for r in dup_renames)

    # Kiểm chứng `scope` (`files`, `capability`, `cluster`)
    files_delta = arch_delta_for_project(store, repo, base="v1", head="HEAD", scope="files")
    assert files_delta["scope"] == "files"
    assert any(b["id"] == "file:billing/pay.py" for b in files_delta["added_blocks"])

    cap_delta = arch_delta_for_project(store, repo, base="v1", head="HEAD", scope="capability")
    assert cap_delta["scope"] == "capability"
    assert any(b["id"] == "cap:payment" for b in cap_delta["added_blocks"])

    cluster_delta = arch_delta_for_project(store, repo, base="v1", head="HEAD", scope="cluster")
    assert cluster_delta["scope"] == "cluster"
    assert cluster_delta["comparable"] is True

    # Working tree giữ nguyên nội dung chưa commit
    assert (repo / "billing" / "pay.py").read_text(encoding="utf-8") == dirty_text


def test_arch_delta_fail_closed_invalid_ref_shallow_no_git_and_not_repo(tmp_path, monkeypatch, index_project):
    import nexgraph_engine.analysis.arch.delta as delta_mod

    # 1. Thư mục thường (not_repo) không có snapshot -> fail-closed, không trả delta=0 giả
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "app.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    plain_store, _, _ = index_project(plain)
    plain_res = arch_delta_for_project(plain_store, plain)
    assert plain_res["comparable"] is False
    assert plain_res["status"] == "not_repo"

    # 2. Repo Git thật: ref `-bad` / `--evil` / newline / không tồn tại -> fail-closed `invalid_ref`
    repo = tmp_path / "valid_repo"
    (repo / "a").mkdir(parents=True)
    (repo / "a" / "m.py").write_text("def m():\n    return 1\n", encoding="utf-8")
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "c1")
    (repo / "a" / "m.py").write_text("def m():\n    return 2\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "c2")

    store, _, _ = index_project(repo)
    for bad in ("-bad", "--upload-pack=evil", "bad\nref", "a..b", "ref:path", "missing-branch-xyz"):
        bad_res = arch_delta_for_project(store, repo, base=bad, head="HEAD")
        assert bad_res["comparable"] is False
        assert bad_res["status"] == "invalid_ref"

    # 3. Shallow clone (--depth=1) -> fail-closed `shallow_clone`
    shallow = tmp_path / "shallow_repo"
    subprocess.run(
        ["git", "clone", "--depth=1", repo.as_uri(), str(shallow)],
        check=True,
        capture_output=True,
    )
    sh_store, _, _ = index_project(shallow)
    sh_res = arch_delta_for_project(sh_store, shallow)
    assert sh_res["comparable"] is False
    assert sh_res["status"] == "shallow_clone"

    # 4. Giả lập thiếu `git` (`FileNotFoundError`) -> fail-closed `no_git`
    def _missing_git(*args, **kwargs):
        raise FileNotFoundError("git missing")

    monkeypatch.setattr(delta_mod, "run_captured", _missing_git)
    no_git_res = arch_delta_for_project(store, repo, base="HEAD~1", head="HEAD")
    assert no_git_res["comparable"] is False
    assert no_git_res["status"] == "no_git"


def test_arch_delta_batch_parser_handles_missing_non_blob_and_spaces(tmp_path):
    from nexgraph_engine.analysis.arch.delta import _parse_cat_file_batch, build_view_from_git

    raw = (
        b"deadbeef missing\n"
        b"1111111111111111111111111111111111111111 tree 4\nabcd\n"
        b"2222222222222222222222222222222222222222 blob 11\nhello world\n"
        b"3333333333333333333333333333333333333333 blob 0\n\n"
    )
    parsed = _parse_cat_file_batch(raw, ["s:missing", "s:tree", "s:with space.ts", "s:empty.ts"])
    assert parsed == {"s:with space.ts": "hello world", "s:empty.ts": ""}

    repo = tmp_path / "space_repo"
    (repo / "a").mkdir(parents=True)
    (repo / "b").mkdir(parents=True)
    (repo / "b" / "target file.ts").write_text("export const x = 1\n", encoding="utf-8")
    (repo / "a" / "main.ts").write_text("import { x } from '../b/target file'\nexport const y = x\n", encoding="utf-8")
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@nexgraph.local")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "c1")

    view, sha = build_view_from_git(repo, "HEAD")
    assert sha is not None
    assert view is not None
    assert any(link.source == "dir:a" and link.target == "dir:b" for link in view.links)
