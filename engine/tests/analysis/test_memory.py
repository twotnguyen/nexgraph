"""W10: bộ nhớ làm việc (đánh giá → bài học) và Memory neo vào node (remember/recall)."""
import json
import unicodedata
from contextlib import closing
from datetime import UTC, datetime, timedelta

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.analysis.memory import MemoryBusy, lessons, rate, recall, remember, writer
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.publication import graph_writer

AUTH = "lib/services/auth_service.dart#file"
LOGIN = "lib/screens/login_screen.dart#file"
BUTTON = "lib/widgets/primary_button.dart#file"
NOW = datetime(2026, 11, 21, tzinfo=UTC)


@pytest.fixture
def project(api, copy_fixture):
    root = copy_fixture("bookstore_app")
    p = api.open(root)
    assert api.index(p["project_id"])["state"] == "done"
    info = api.app.state.services.registry.get(p["project_id"])
    return p["project_id"], info.graph_db, root


def at(days_ago: float) -> datetime:
    return NOW - timedelta(days=days_ago)


def test_ratings_become_lessons(project):
    _, db, _ = project
    with writer(db) as conn:
        rate(conn, "Đăng nhập ở đâu?", "AuthService.login", "huu_ich", [AUTH, LOGIN], now=at(1))
        rate(conn, "Ai gọi login?", "LoginScreen", "huu_ich", [AUTH], now=at(2))
        rate(conn, "Nút bấm?", "PrimaryButton", "ngo_cut", [BUTTON], now=at(1))
        rate(conn, "Lưu token ở đâu?", "localStorage", "da_sua", [AUTH], correction="SharedPreferences", now=at(0))
    with closing(open_graph_db(db, read_only=True)) as conn:
        out = lessons(conn, now=NOW)
    assert out["counts"] == {"useful": 2, "dead_end": 1, "corrected": 1, "unmarked": 0}
    assert [e["node"] for e in out["contested"]] == [AUTH]  # 2 hữu ích + 1 đã sửa
    assert [e["node"] for e in out["tentative"]] == [LOGIN]
    assert out["dead_ends"][0]["question"] == "Nút bấm?"
    assert out["corrections"][0]["correction"] == "SharedPreferences"
    assert out["labels"][AUTH] == "auth_service.dart"


def test_tentative_below_two_corroborations(project):
    _, db, _ = project
    with writer(db) as conn:
        rate(conn, "q1", "a", "huu_ich", [AUTH], now=at(1))
    with closing(open_graph_db(db, read_only=True)) as conn:
        one = lessons(conn, now=NOW)
    assert one["preferred"] == [] and [e["node"] for e in one["tentative"]] == [AUTH]
    with writer(db) as conn:
        rate(conn, "q2", "a", "huu_ich", [AUTH], now=at(1))
    with closing(open_graph_db(db, read_only=True)) as conn:
        two = lessons(conn, now=NOW)
    assert [e["node"] for e in two["preferred"]] == [AUTH] and two["tentative"] == []


def test_decay_uses_injected_now(project):
    _, db, _ = project
    with writer(db) as conn:
        rate(conn, "cũ", "a", "huu_ich", [AUTH], now=at(90))  # 3 chu kỳ bán rã → 0,125
        rate(conn, "mới", "a", "ngo_cut", [AUTH], now=at(0))
    with closing(open_graph_db(db, read_only=True)) as conn:
        out = lessons(conn, now=NOW)
        later = lessons(conn, now=NOW + timedelta(days=30))
    entry = out["contested"][0]
    assert entry["verdict"] == "dead end" and entry["score"] == pytest.approx(0.125 - 1.0)
    assert later["contested"][0]["score"] == pytest.approx(0.0625 - 0.5)


def test_recall_by_node_and_by_query(project):
    _, db, _ = project
    with writer(db) as conn:
        remember(conn, "decision", "Token lưu trong SharedPreferences", [AUTH], "nguoi_dung")
        remember(conn, "owner", "Nhóm Tình phụ trách màn hình đăng nhập", [LOGIN], "mcp")
        rate(conn, "Đăng nhập ở đâu?", "AuthService", "huu_ich", [AUTH], now=at(1))
    with closing(open_graph_db(db, read_only=True)) as conn:
        by_node = recall(conn, node_id=AUTH, now=NOW)
        by_query = recall(conn, query="sharedpreferences token")
    assert by_node["node_exists"] is True
    assert {m["kind"] for m in by_node["memories"]} == {"decision", "danh_gia"}
    assert by_node["lesson"]["status"] == "tentative"
    rating = next(m for m in by_node["memories"] if m["kind"] == "danh_gia")
    assert rating["outcome"] == "huu_ich" and rating["question"] == "Đăng nhập ở đâu?" and rating["answer"] == "AuthService"
    assert [m["text"] for m in by_query["memories"]] == ["Token lưu trong SharedPreferences"]


def test_remember_merges_duplicates(project):
    _, db, _ = project
    with writer(db) as conn:
        first = remember(conn, "lesson", "Đừng sửa cache!", [AUTH, LOGIN], "mcp")
        same = remember(conn, "lesson", "  đừng   SỬA cache ", [LOGIN, AUTH], "nguoi_dung")
        other_nodes = remember(conn, "lesson", "Đừng sửa cache", [AUTH], "mcp")
        other_kind = remember(conn, "incident", "Đừng sửa cache", [AUTH, LOGIN], "mcp")
        count = conn.execute("SELECT count(*) FROM ky_uc").fetchone()[0]
    assert first["created"] and not same["created"] and same["id"] == first["id"]
    assert other_nodes["created"] and other_kind["created"] and count == 3


def test_remember_validates_input(project):
    _, db, _ = project
    with writer(db) as conn:
        for kind, text, nodes in [("note", "x", []), ("lesson", "  ", []), ("lesson", "x" * 4001, []),
                                  ("lesson", "x", [AUTH] * 51), ("lesson", "x", ["khong/co#file"])]:
            with pytest.raises(ValueError):
                remember(conn, kind, text, nodes, "mcp")


def test_remember_while_indexing_is_rejected(project):
    _, db, _ = project
    with graph_writer(db), pytest.raises(MemoryBusy), writer(db) as conn:  # khoá mà index giữ suốt lúc dựng bản tạm và công bố
        remember(conn, "lesson", "x", [], "mcp")


def test_memory_survives_reindex_without_node(api, project):
    pid, db, root = project
    with writer(db) as conn:
        remember(conn, "incident", "Nút bấm từng lỗi", [BUTTON, AUTH], "nguoi_dung")
        rate(conn, "q", "a", "huu_ich", [BUTTON], now=at(1))
    (root / "lib/widgets/primary_button.dart").unlink()
    assert api.index(pid)["state"] == "done"
    with closing(open_graph_db(db, read_only=True)) as conn:
        out = recall(conn, node_id=BUTTON, now=NOW)
        assert lessons(conn, now=NOW)["tentative"] == []  # bài học bỏ node đã mất, giống vendor
    assert out["node_exists"] is False
    incident = next(m for m in out["memories"] if m["kind"] == "incident")
    assert incident["missing_node_ids"] == [BUTTON]


# --- API -----------------------------------------------------------------------------------------------------------

def test_api_memory_flow(api, project):
    pid, _, _ = project
    r = api.post(f"/v1/projects/{pid}/memory/ratings", json={
        "question": "Đăng nhập ở đâu?", "answer": "Xem lib/services/auth_service.dart:3", "outcome": "huu_ich",
        "citations": [{"file": "lib/services/auth_service.dart", "line": 3}, {"file": "khong_co.dart", "line": 1}]})
    assert r.status_code == 200, r.text
    assert r.json()["node_ids"] and all(n.startswith("lib/services/auth_service.dart") for n in r.json()["node_ids"])
    r = api.post(f"/v1/projects/{pid}/memory", json={"kind": "owner", "text": "Tình", "node_ids": [AUTH]})
    assert r.status_code == 200 and r.json()["created"] is True
    assert api.post(f"/v1/projects/{pid}/memory", json={"kind": "x", "text": "a", "node_ids": []}).status_code == 400
    assert api.post(f"/v1/projects/{pid}/memory/ratings", json={
        "question": "q", "answer": "a", "outcome": "da_sua", "citations": []}).status_code == 400  # thiếu cách đúng
    got = api.get(f"/v1/projects/{pid}/memory", params={"node": AUTH}).json()
    assert [m["kind"] for m in got["memories"]] == ["owner", "danh_gia"]  # cùng giây: id mới trước
    assert api.get(f"/v1/projects/{pid}/lessons").json()["total"] == 1


def test_api_rejects_write_while_index_running(api, project):
    pid, db, _ = project
    with graph_writer(db):
        r = api.post(f"/v1/projects/{pid}/memory", json={"kind": "lesson", "text": "x", "node_ids": []})
    assert r.status_code == 409 and r.json()["error"]["code"] == "index_running"


# --- MCP -----------------------------------------------------------------------------------------------------------

def _call(server, name: str, args: dict):
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            return await client.call_tool(name, args)
    return anyio.run(run)


def _body(result):
    assert result.isError is False, result.content[0].text
    return result.structuredContent if result.structuredContent is not None else json.loads(result.content[0].text)


def test_mcp_remember_and_recall(project, tmp_path):
    _, db, root = project
    server = build_server(root, tmp_path / "appdata")
    first = _body(_call(server, "remember", {"kind": "lesson", "text": "Đừng sửa cache", "node_ids": [AUTH]}))
    again = _body(_call(server, "remember", {"kind": "lesson", "text": "đừng sửa cache.", "node_ids": [AUTH]}))
    assert first["created"] and not again["created"] and again["id"] == first["id"]
    got = _body(_call(server, "recall", {"node_id": AUTH}))
    assert [m["text"] for m in got["memories"]] == ["Đừng sửa cache"]
    with closing(open_graph_db(db, read_only=True)) as conn:
        assert conn.execute("SELECT nguon FROM ky_uc").fetchone()[0] == "mcp"
    bad = _call(server, "recall", {})
    assert bad.isError
    with graph_writer(db):
        busy = _call(server, "remember", {"kind": "lesson", "text": "y", "node_ids": []})
    assert busy.isError and "lập chỉ mục" in busy.content[0].text


# --- Sửa sau kiểm thử độc lập ---------------------------------------------------------------------------------------

MODEL = {"X-NexGraph-Audience": "model"}


def test_recall_hides_memories_of_sources_excluded_from_ai(api, project, tmp_path):
    pid, db, root = project
    with writer(db) as conn:
        remember(conn, "lesson", "Khoá api nằm trong auth service", [AUTH], "nguoi_dung")
        remember(conn, "owner", "Nhóm UI phụ trách nút", [BUTTON], "nguoi_dung")
        rate(conn, "auth service lưu token ở đâu?", "bí mật", "da_sua", [AUTH], correction="khoá api", now=at(1))
    (root / ".gitignore").write_text("lib/services/\n", encoding="utf-8")

    def check():
        server = build_server(root, tmp_path / "appdata")
        blocked = _call(server, "recall", {"node_id": AUTH})
        assert blocked.isError and "loại khỏi ngữ cảnh AI" in blocked.content[0].text
        for q in ("auth service", "khoá api", "services"):
            assert _body(_call(server, "recall", {"query": q}))["memories"] == []
        assert [m["kind"] for m in _body(_call(server, "recall", {"query": "nút"}))["memories"]] == ["owner"]
        assert api.get(f"/v1/projects/{pid}/memory", params={"node": AUTH}, headers=MODEL).status_code == 403
        assert api.get(f"/v1/projects/{pid}/memory", params={"q": "khoá api"}, headers=MODEL).json()["memories"] == []
        model_lessons = api.get(f"/v1/projects/{pid}/lessons", headers=MODEL).json()
        assert model_lessons["corrections"] == [] and AUTH not in model_lessons["labels"]
        # Giao diện của người dùng (không phải model) vẫn thấy đủ.
        assert len(api.get(f"/v1/projects/{pid}/memory", params={"node": AUTH}).json()["memories"]) == 2

    check()
    assert api.index(pid)["state"] == "done"  # node bị loại khỏi graph: vẫn phải ẩn
    with closing(open_graph_db(db, read_only=True)) as conn:
        assert conn.execute("SELECT count(*) FROM nut WHERE id_nut = ?", (AUTH,)).fetchone()[0] == 0
    server = build_server(root, tmp_path / "appdata")
    assert _call(server, "recall", {"node_id": AUTH}).isError
    assert _body(_call(server, "recall", {"query": "khoá api"}))["memories"] == []


def test_dedupe_keeps_opposite_meanings(project):
    _, db, _ = project
    with writer(db) as conn:
        pairs = [("giá trị phải > 0", "giá trị phải < 0"), ("x = -1", "x = 1"), ("Dùng C++", "Dùng C#")]
        for a, b in pairs:
            assert remember(conn, "lesson", a, [], "mcp")["created"]
            assert remember(conn, "lesson", b, [], "mcp")["created"]
        assert remember(conn, "lesson", unicodedata.normalize("NFC", "Đừng sửa cache"), [AUTH, LOGIN], "mcp")["created"]
        assert not remember(conn, "lesson", unicodedata.normalize("NFD", "  ĐỪNG  sửa cache. "), [LOGIN, AUTH], "mcp")["created"]


def test_control_chars_and_long_question(api, project):
    pid, db, _ = project
    r = api.post(f"/v1/projects/{pid}/memory", json={"kind": "lesson", "text": "\x00", "node_ids": []})
    assert r.status_code == 400
    r = api.post(f"/v1/projects/{pid}/memory/ratings", json={"question": "q" * 5000, "answer": "a\x00b",
                                                               "outcome": "huu_ich", "citations": []})
    assert r.status_code == 200, r.text
    with closing(open_graph_db(db, read_only=True)) as conn:
        body = json.loads(conn.execute("SELECT noi_dung FROM ky_uc").fetchone()[0])
    assert len(body["question"]) == 4000 and body["answer"] == "ab"


def test_mcp_remember_does_not_recreate_missing_db(project, tmp_path):
    _, db, root = project
    server = build_server(root, tmp_path / "appdata")
    db.unlink()
    for suffix in ("-wal", "-shm"):
        db.with_name(db.name + suffix).unlink(missing_ok=True)
    r = _call(server, "remember", {"kind": "lesson", "text": "x", "node_ids": []})
    assert r.isError and "sqlite" not in r.content[0].text.lower()
    assert not db.exists()


def test_source_filter_handles_both_legacy_and_graphify_node_ids(tmp_path):
    """P5 (`memory.source_filter`): lọc theo bảng `nut`/`tep` cho cả id `<path>::<sym>#<kind>` lẫn `<gid>#<kind>`."""
    from nexgraph_engine.analysis.memory import source_filter
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import FileRec, Node

    root = tmp_path / "mem_filter"
    (root / "private").mkdir(parents=True)
    (root / "src").mkdir()
    (root / "private" / "secret.py").write_text("def leak():\n    return 1\n", encoding="utf-8")
    (root / "src" / "ok.py").write_text("def ok():\n    return 2\n", encoding="utf-8")
    (root / ".gitignore").write_text("private/\n", encoding="utf-8")

    db = tmp_path / "graph.db"
    conn = open_graph_db(db)
    try:
        store = GraphStore(conn)
        store.init_project("mem_filter", has_git=False)
        run_id = store.begin_run(files_total=2, kind="day_du")
        store.add_file(run_id, FileRec("private/secret.py", "python", 25, 1, "a" * 64))
        store.add_file(run_id, FileRec("src/ok.py", "python", 21, 1, "b" * 64))
        store.add_nodes([
            Node("private_secret_leak#function", NodeKind.FUNCTION, "leak()", "private/secret.py::leak()",
                 file="private/secret.py", line_start=1, line_end=2),
            Node("src_ok_ok#function", NodeKind.FUNCTION, "ok()", "src/ok.py::ok()",
                 file="src/ok.py", line_start=1, line_end=2),
            Node("private/secret.py::leak#function", NodeKind.FUNCTION, "leak", "leak",
                 file="private/secret.py", line_start=1, line_end=2),
            Node("src/ok.py::ok#function", NodeKind.FUNCTION, "ok", "ok",
                 file="src/ok.py", line_start=1, line_end=2),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        remember(conn, "incident", "Mật khẩu ở hàm leak", ["private_secret_leak#function"], "nguoi_dung")
        remember(conn, "lesson", "Hàm ok an toàn", ["src_ok_ok#function"], "nguoi_dung")
        conn.commit()

        policy = SourcePolicy(root)
        allows = source_filter(policy, conn)
        assert not allows("private_secret_leak#function")
        assert allows("src_ok_ok#function")
        assert not allows("private/secret.py::leak#function")
        assert allows("src/ok.py::ok#function")

        out = recall(conn, query="Mật khẩu", allows=allows)
        assert out["memories"] == []
        ok_out = recall(conn, query="an toàn", allows=allows)
        assert len(ok_out["memories"]) == 1
    finally:
        conn.close()


def test_recall_scope_investigation_readonly_source_policy_and_project_isolation(tmp_path):
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.core.errors import ApiError
    from nexgraph_engine.core.schema.db import open_app_db
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import FileRec, Node
    from nexgraph_engine.storage.store.projects import ProjectRegistry

    appdata = tmp_path / "appdata"
    root = tmp_path / "inv_repo"
    other_root = tmp_path / "other_repo"
    (root / "secret").mkdir(parents=True)
    (root / "src").mkdir()
    other_root.mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "secret" / "vault.py").write_text("def vault_fn():\n    return 1\n", encoding="utf-8")
    (root / "src" / "orders.py").write_text("def save_order():\n    return 2\n", encoding="utf-8")

    reg = ProjectRegistry(appdata)
    pid = reg.open_project(root).project_id
    other_pid = reg.open_project(other_root).project_id

    graph_db = tmp_path / "graph.db"
    gconn = open_graph_db(graph_db)
    try:
        store = GraphStore(gconn)
        store.init_project("inv_repo", has_git=False, project_id=pid)
        run_id = store.begin_run(files_total=2, kind="day_du")
        store.add_file(run_id, FileRec("secret/vault.py", "python", 25, 1, "a" * 64))
        store.add_file(run_id, FileRec("src/orders.py", "python", 25, 1, "b" * 64))
        store.add_nodes([
            Node("secret/vault.py::vault_fn#function", NodeKind.FUNCTION, "vault_fn", "vault_fn",
                 file="secret/vault.py", line_start=1, line_end=2),
            Node("src/orders.py::save_order#function", NodeKind.FUNCTION, "save_order", "save_order",
                 file="src/orders.py", line_start=1, line_end=2),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()
    finally:
        gconn.close()

    # Tạo 4 sổ: công khai hợp lệ, chứa tệp bị .gitignore, mục riêng tư (shared=False), và sổ của dự án khác.
    app_conn = open_app_db(appdata / "app.db")
    try:
        prefs = AppPrefsStore(app_conn)
        prefs.save_investigation(
            pid,
            {
                "id": "inv-public",
                "title": "Kiểm chứng save_order",
                "question": "save_order có ghi danh không?",
                "status": "inconclusive",
                "shared": True,
                "claims": [
                    {
                        "claim_id": "c1",
                        "text": "save_order chỉ lưu đơn",
                        "role": "supporting",
                        "citations": [{"file": "src/orders.py", "line": 1, "node_id": "src/orders.py::save_order#function"}],
                    },
                    {
                        "claim_id": "c-secret",
                        "text": "Bằng chứng bí mật không được lộ",
                        "role": "unknown",
                        "citations": [{"file": "secret/vault.py", "line": 1, "node_id": "secret/vault.py::vault_fn#function"}],
                    },
                ],
                "evidence": [
                    {"evidence_id": "ev-ok", "role": "supporting", "file": "src/orders.py", "line": 1},
                    {"evidence_id": "ev-sec", "role": "unknown", "file": "secret/vault.py", "line": 1},
                ],
                "anchors": [
                    {"file": "src/orders.py", "line": 1, "node_id": "src/orders.py::save_order#function"},
                    {"file": "secret/vault.py", "line": 1, "node_id": "secret/vault.py::vault_fn#function"},
                ],
            },
        )
        prefs.save_investigation(
            pid,
            {
                "id": "inv-secret-only",
                "title": "Điều tra tệp bí mật",
                "question": "Khoá mật khẩu ở đâu?",
                "status": "open",
                "shared": True,
                "evidence": [{"evidence_id": "ev-only-sec", "role": "unknown", "file": "secret/vault.py", "line": 1}],
            },
        )
        prefs.save_investigation(
            pid,
            {
                "id": "inv-private",
                "title": "Ghi chú riêng tư của người dùng",
                "question": "Mục riêng không chia sẻ cho Nex",
                "status": "open",
                "shared": False,
                "evidence": [{"evidence_id": "ev-priv", "role": "unknown", "file": "src/orders.py", "line": 1}],
            },
        )
        prefs.save_investigation(
            other_pid,
            {
                "id": "inv-other",
                "title": "Sổ dự án khác",
                "status": "open",
                "shared": True,
                "evidence": [{"evidence_id": "ev-other", "role": "unknown", "file": "src/orders.py", "line": 1}],
            },
        )
    finally:
        app_conn.close()

    policy = SourcePolicy(root)
    with closing(open_graph_db(graph_db, read_only=True)) as ro_gconn:
        # 1. scope="investigation" cho phép query=None, node_id=None và chỉ đọc app.db
        res = recall(
            ro_gconn,
            query=None,
            node_id=None,
            scope="investigation",
            data_dir=appdata,
            project_id=pid,
            source=policy,
        )
        assert res["scope"] == "investigation"
        assert res["memories"] == []
        ids = [inv["id"] for inv in res["investigations"]]
        assert ids == ["inv-public"]

        # Mọi tệp/nút thuộc secret/ đã bị lọc sạch khỏi anchors, claims và evidence
        serialized = json.dumps(res, ensure_ascii=False)
        assert "secret/vault.py" not in serialized
        assert "vault_fn" not in serialized
        assert "inv-private" not in serialized
        assert "inv-other" not in serialized
        assert [c["claim_id"] for c in res["investigations"][0]["claims"]] == ["c1"]
        assert [e["evidence_id"] for e in res["investigations"][0]["evidence"]] == ["ev-ok"]

        # 2. Hỏi trực tiếp node_id bị .gitignore phải bị chặn bằng protected_source
        with pytest.raises(ApiError) as exc_info:
            recall(
                ro_gconn,
                node_id="secret/vault.py::vault_fn#function",
                scope="investigation",
                data_dir=appdata,
                project_id=pid,
                source=policy,
            )
        assert exc_info.value.code == "protected_source"

        # 3. Xác nhận recall không bao giờ ghi vào ky_uc hay so_dieu_tra
        assert ro_gconn.execute("SELECT count(*) FROM ky_uc").fetchone()[0] == 0

        # 4. Nếu app.db chưa tồn tại ở thư mục khác thì KHÔNG được tự tạo app.db
        empty_data_dir = tmp_path / "empty_appdata"
        empty_data_dir.mkdir()
        empty_res = recall(
            ro_gconn,
            scope="investigation",
            data_dir=empty_data_dir,
            project_id=pid,
            source=policy,
        )
        assert empty_res["investigations"] == []
        assert not (empty_data_dir / "app.db").exists()


def test_h08_lessons_pre_filters_sources_dedupes_copies_and_keeps_contested_sides(tmp_path):
    """H08 Bước 05: lọc SourcePolicy trước khi gộp & phân cụm, không nhân đôi bản sao/ADR muộn, giữ hai phía tranh chấp."""
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "h08_repo"
    (root / "src").mkdir(parents=True)
    (root / "docs").mkdir()
    (root / "secret").mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "src" / "pay.py").write_text("def pay():\n    return 1\n", encoding="utf-8")
    (root / "secret" / "vault.py").write_text("def vault():\n    return 2\n", encoding="utf-8")
    same_adr = "# ADR-01\nUse idempotency key for `pay`\n"
    (root / "docs" / "adr1.md").write_text(same_adr, encoding="utf-8")
    (root / "docs" / "adr1_copy.md").write_text(same_adr, encoding="utf-8")

    same_hash = "c" * 64
    db = tmp_path / "graph.db"
    conn = open_graph_db(db)
    try:
        store = GraphStore(conn)
        store.init_project("h08_repo", has_git=False)
        run_id = store.begin_run(files_total=4, kind="day_du")
        store.add_file(run_id, FileRec("src/pay.py", "python", 25, 1, "a" * 64))
        store.add_file(run_id, FileRec("secret/vault.py", "python", 25, 1, "b" * 64))
        store.add_file(run_id, FileRec("docs/adr1.md", "markdown", len(same_adr), 1, same_hash))
        store.add_file(run_id, FileRec("docs/adr1_copy.md", "markdown", len(same_adr), 2, same_hash))
        pay_nid = "src/pay.py::pay#function"
        vault_nid = "secret/vault.py::vault#function"
        d1_nid = "docs/adr1.md::ADR-01#document"
        d1_copy_nid = "docs/adr1_copy.md::ADR-01#document"
        store.add_nodes([
            Node(pay_nid, NodeKind.FUNCTION, "pay", "pay", file="src/pay.py", line_start=1, line_end=2),
            Node(vault_nid, NodeKind.FUNCTION, "vault", "vault", file="secret/vault.py", line_start=1, line_end=2),
            Node(d1_nid, NodeKind.DOCUMENT, "ADR-01", "ADR-01", file="docs/adr1.md", line_start=1, line_end=2),
            Node(d1_copy_nid, NodeKind.DOCUMENT, "ADR-01", "ADR-01", file="docs/adr1_copy.md", line_start=1, line_end=2),
        ])
        cid = store.add_community("Payments", 0.9, ["src/pay.py"])
        conn.execute("UPDATE nut SET ma_khoi = ? WHERE id_nut = ?", (cid, pay_nid))
        store.add_edges([Edge(source=d1_nid, target=pay_nid, type=EdgeType.DOCUMENTS, line=2)])
        store.set_run_state(run_id, "hoan_tat", files_done=4, files_total=4)
        store.commit()

        edges_before = conn.execute("SELECT count(*) FROM canh").fetchone()[0]

        # Đánh giá trên bản gốc và bản sao giống hệt (ADR nhập muộn) + đánh giá vào nguồn bị loại (.gitignore)
        rate(conn, "ADR-01 quy định gì?", "Dùng idempotency key", "huu_ich", [d1_nid], now=at(2))
        rate(conn, "ADR-01 quy định gì?", "Dùng idempotency key", "huu_ich", [d1_copy_nid], now=at(1))
        rate(conn, "pay xử lý lỗi sao?", "Retry 3 lần", "huu_ich", [pay_nid], now=at(2))
        rate(conn, "pay có lưu cache không?", "Không lưu", "ngo_cut", [pay_nid], now=at(1))
        rate(conn, "vault chứa key nào?", "Key bí mật", "huu_ich", [vault_nid], now=at(0))
        conn.commit()

        policy = SourcePolicy(root)
        out = lessons(conn, now=NOW, source=policy)
        # Nguồn bị loại (secret/vault.py) bị lọc TRƯỚC khi gộp -> không xuất hiện ở counts, labels hay by_community
        assert vault_nid not in out["labels"]
        assert out["counts"]["useful"] == 2  # adr1 (1 sau khử trùng bản sao) + pay (1), vault bị loại
        assert out["counts"]["dead_end"] == 1
        # Hai bản sao cùng hash (adr1 & adr1_copy) không nhân đôi n
        adr_entry = next(e for e in out["tentative"] if e["node"] == d1_nid)
        assert adr_entry["n"] == 1
        assert d1_copy_nid not in [e["node"] for e in out["tentative"] + out["preferred"]]
        # Hai nhận xét trái nhau trên pay giữ cả hai phía ở contested và evidence, không sửa cạnh mã
        assert [e["node"] for e in out["contested"]] == [pay_nid]
        assert out["contested"][0]["pos"] == 1 and out["contested"][0]["neg"] == 1
        assert "Payments" in out["by_community"]
        assert pay_nid in out["evidence"]
        assert conn.execute("SELECT count(*) FROM canh").fetchone()[0] == edges_before

        # recall(scope='lessons') trả đúng tập đã lọc qua SourcePolicy
        rec = recall(conn, scope="lessons", now=NOW, source=policy)
        assert rec["scope"] == "lessons"
        assert vault_nid not in rec["lessons"]["labels"]
    finally:
        conn.close()
