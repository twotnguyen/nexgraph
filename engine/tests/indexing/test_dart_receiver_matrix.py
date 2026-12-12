"""W2.3 — Ma trận Receiver Dart/Flutter (100% clean-room Apache-2.0): kiểm 8 ca chuẩn exact-target ID."""
from __future__ import annotations

import hashlib
import threading
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.dart.extractor import extract_dart
from nexgraph_engine.indexing.index.resolver import resolve_references
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.core.schema.enums import NodeKind


def _index_dart_project(root: Path, db_path: Path) -> GraphStore:
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(root.name, has_git=False)
    res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
    assert res.state == "hoan_tat", res
    return store


def _call_targets(store: GraphStore, source_id: str) -> set[tuple[str, str | None]]:
    rows = store.conn.execute(
        "SELECT nd.id_nut, c.loai_con FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE ns.id_nut = ? AND c.loai_canh = 'CALLS'",
        (source_id,),
    ).fetchall()
    return {(str(r[0]), r[1]) for r in rows}


def test_dart_receiver_matrix_all_eight_cases_exact_targets(tmp_path: Path):
    """Kiểm đủ 8 ca ma trận receiver Dart:
    1) svc.save()
    2) optSvc?.save()
    3) optSvc!.save()
    4) svc.getRepo().save()
    5) getTyped<User>().save()
    6) (await loadSvc()).save() — TUYỆT ĐỐI không đoán nhầm sang WrongTarget.save() và ghi vào unresolved (`that_bai`)
    7) repos[0].save()
    8) part 'user.g.dart' + factory User.fromJson(...) => _$UserFromJson(j) & User.fromJson(j).save()
    """
    root = tmp_path / "dart_matrix"
    (root / "lib").mkdir(parents=True)
    (root / "pubspec.yaml").write_text("name: dart_matrix\n", encoding="utf-8")

    (root / "lib" / "models.dart").write_text(
        "part 'models.g.dart';\n\n"
        "class Repo {\n"
        "  void save() {}\n"
        "}\n\n"
        "class User {\n"
        "  void save() {}\n"
        "  factory User.fromJson(Map<String, dynamic> j) => _$UserFromJson(j);\n"
        "}\n\n"
        "class WrongTarget {\n"
        "  void uniqueOnlyHere() {}\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "lib" / "service.dart").write_text(
        "import 'models.dart';\n\n"
        "class AuthService {\n"
        "  void save() {}\n"
        "  Repo getRepo() => Repo();\n"
        "}\n\n"
        "T getTyped<T>() => throw UnimplementedError();\n\n"
        "Future<dynamic> loadSvc() async => AuthService();\n",
        encoding="utf-8",
    )
    (root / "lib" / "caller.dart").write_text(
        "import 'models.dart';\n"
        "import 'service.dart';\n\n"
        "void caseDirect(AuthService svc) {\n"
        "  svc.save();\n"
        "}\n\n"
        "void caseNullAware(AuthService? optSvc) {\n"
        "  optSvc?.save();\n"
        "}\n\n"
        "void caseNullAssert(AuthService? optSvc) {\n"
        "  optSvc!.save();\n"
        "}\n\n"
        "void caseChained(AuthService svc) {\n"
        "  svc.getRepo().save();\n"
        "}\n\n"
        "void caseGeneric() {\n"
        "  getTyped<User>().save();\n"
        "}\n\n"
        "Future<void> caseAwaitNoWrongTarget() async {\n"
        "  (await loadSvc()).uniqueOnlyHere();\n"
        "}\n\n"
        "void caseIndexed(List<Repo> repos) {\n"
        "  repos[0].save();\n"
        "}\n\n"
        "void caseFromJsonChain(Map<String, dynamic> raw) {\n"
        "  User.fromJson(raw).save();\n"
        "}\n",
        encoding="utf-8",
    )

    store = _index_dart_project(root, tmp_path / "graph.db")
    try:
        # 1) svc.save() -> AuthService.save
        assert ("lib/service.dart::AuthService.save#method", "calls.typed_receiver") in _call_targets(
            store, "lib/caller.dart::caseDirect#function"
        )
        # 2) optSvc?.save() -> AuthService.save
        assert ("lib/service.dart::AuthService.save#method", "calls.typed_receiver") in _call_targets(
            store, "lib/caller.dart::caseNullAware#function"
        )
        # 3) optSvc!.save() -> AuthService.save
        assert ("lib/service.dart::AuthService.save#method", "calls.typed_receiver") in _call_targets(
            store, "lib/caller.dart::caseNullAssert#function"
        )
        # 4) svc.getRepo().save() -> Repo.save (KHÔNG nối nhầm sang AuthService.save hoặc User.save)
        chained_targets = {t for t, _ in _call_targets(store, "lib/caller.dart::caseChained#function")}
        assert "lib/models.dart::Repo.save#method" in chained_targets
        assert "lib/service.dart::AuthService.save#method" not in chained_targets
        assert "lib/models.dart::User.save#method" not in chained_targets

        # 5) getTyped<User>().save() -> User.save
        gen_targets = {t for t, _ in _call_targets(store, "lib/caller.dart::caseGeneric#function")}
        assert "lib/models.dart::User.save#method" in gen_targets
        assert "lib/models.dart::Repo.save#method" not in gen_targets

        # 6) (await loadSvc()).uniqueOnlyHere() -> KHÔNG được đoán nhầm WrongTarget.uniqueOnlyHere, ghi unresolved `that_bai`
        await_targets = {t for t, _ in _call_targets(store, "lib/caller.dart::caseAwaitNoWrongTarget#function")}
        assert "lib/models.dart::WrongTarget.uniqueOnlyHere#method" not in await_targets
        assert "lib/service.dart::loadSvc#function" in await_targets
        failed_await = store.conn.execute(
            "SELECT ten_tham_chieu, trang_thai FROM tham_chieu_chua_phan_giai tc"
            " JOIN nut n ON n.ma_nut = tc.ma_nut_nguon"
            " WHERE n.id_nut = 'lib/caller.dart::caseAwaitNoWrongTarget#function'"
            " AND tc.ten_tham_chieu LIKE 'await:%'"
        ).fetchall()
        assert len(failed_await) == 1 and failed_await[0][1] == "that_bai"

        # 7) repos[0].save() -> Repo.save
        idx_targets = {t for t, _ in _call_targets(store, "lib/caller.dart::caseIndexed#function")}
        assert "lib/models.dart::Repo.save#method" in idx_targets
        assert "lib/models.dart::User.save#method" not in idx_targets

        # 8) part '*.g.dart' + fromJson idiom: User.fromJson -> User (generated_fromjson) và User.fromJson(raw).save() -> User.save
        assert ("lib/models.dart::User#class", "calls.generated_fromjson") in _call_targets(
            store, "lib/models.dart::User.fromJson#method"
        )
        assert "lib/models.dart::User.save#method" in {
            t for t, _ in _call_targets(store, "lib/caller.dart::caseFromJsonChain#function")
        }

        # Kiểm stats() phản ánh unresolved_ref_count & call_resolution_rate
        st = store.stats()
        assert st["unresolved_ref_count"] >= 1
        assert 0.0 < st["call_resolution_rate"] < 1.0
    finally:
        store.conn.close()


def test_dart_part_and_part_of_bidirectional_imports_and_shared_symbols(tmp_path: Path):
    """`part` và `part of` tạo cạnh `IMPORTS` hai chiều (`loai_con = 'part'`) và chia sẻ ký hiệu thư viện."""
    conn = open_graph_db(tmp_path / "part.db")
    store = GraphStore(conn)
    try:
        store.init_project("part_demo", has_git=False)
        run_id = store.begin_run(files_total=2)

        files = {
            "lib/user.dart": (
                "part 'user_part.dart';\n"
                "class User {\n"
                "  factory User.fromJson(Map<String, dynamic> j) => _$UserFromJson(j);\n"
                "}\n"
            ),
            "lib/user_part.dart": (
                "part of 'user.dart';\n"
                "User _$UserFromJson(Map<String, dynamic> j) => User();\n"
            ),
        }
        for rel, content in files.items():
            raw = content.encode("utf-8")
            rec = FileRec(rel, "dart", len(raw), 1, hashlib.sha256(raw).hexdigest())
            store.add_file(run_id, rec)
            store.add_nodes([Node(id=file_node_id(rel), kind=NodeKind.FILE, label=rel.rsplit("/", 1)[-1],
                                  qualified_name=rel, file=rel)])
            ext = extract_dart(rel, raw, is_test=False)
            store.add_nodes(ext.nodes)
            store.add_edges(ext.edges)
            store.add_unresolved(ext.refs)
            if ext.bindings:
                store.add_bindings(ext.bindings)

        resolve_references(store, package_name="part_demo")

        part_edges = {
            (str(r[0]), str(r[1]), r[2])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.loai_con FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'IMPORTS'"
            )
        }
        assert ("lib/user.dart#file", "lib/user_part.dart#file", "part") in part_edges
        assert ("lib/user_part.dart#file", "lib/user.dart#file", "part") in part_edges

        # User.fromJson gọi đúng hàm `_$UserFromJson` trong tệp part
        assert "lib/user_part.dart::_$UserFromJson#function" in {
            t for t, _ in _call_targets(store, "lib/user.dart::User.fromJson#method")
        }
    finally:
        conn.close()
