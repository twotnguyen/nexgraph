import json
import os
import re

import pytest

from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.interfaces.mcp.server import build_server
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from support import call, payload

MODEL = {"X-NexGraph-Audience": "model"}
FAKE_SECRET = "FAKE_GROUP6_PRIVATE_SENTINEL"


def test_secret_shaped_document_names_are_blocked_without_exemption(tmp_path):
    """Quyết định lead (re-review #52 vòng 3): che bằng regex không bao giờ kín nên KHÔNG miễn theo tên tệp.

    Mọi tên trông như kho bí mật — kể cả tài liệu chữ — bị loại khỏi nguồn cho model như trên `main`.
    """
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "secret.md").write_text("x", encoding="utf-8")
    (tmp_path / "docs" / "secrets.md").write_text("x", encoding="utf-8")
    (tmp_path / "SECRETS.txt").write_text("x", encoding="utf-8")
    (tmp_path / "secrets").mkdir()
    (tmp_path / "secrets" / "notes.md").write_text("x", encoding="utf-8")
    policy = SourcePolicy(tmp_path)
    for name in ("docs/secret.md", "docs/secrets.md", "SECRETS.txt", "secrets/notes.md"):
        assert not policy.allows(name), name


def test_document_and_config_names_that_look_like_secret_stores_are_blocked(tmp_path):
    """Mọi đuôi tài liệu/cấu hình mang tên nhạy cảm đều bị loại, không có danh sách miễn theo đuôi."""
    names = ["docs/secret.md", "docs/secrets.md", "docs/secrets.txt", "SECRETS.txt",
             "service-account.json", "config/secrets.yaml", "config/secrets.yml", "credentials.json",
             "docs/passwords.txt", "docs/token.md", "docs/secret.md.bak"]
    for name in names:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")
    policy = SourcePolicy(tmp_path)
    for name in names:
        assert not policy.allows(name), name


CLOUD_CRED_NAMES = ["kubeconfig", "kubeconfig.yaml", "kubeconfig-prod.yaml", "sub/kubeconfig.yaml",
                    ".kube/config", "service-account-prod.json", "service_account.yaml",
                    "service.account.toml", "prod-sa-key.json", "gcp-nexgraph.json"]


def test_cloud_credential_names_are_blocked(tmp_path):
    """Review #52 Important 3: kubeconfig, service-account*, *-sa-key*.json, gcp-*.json là khoá thật."""
    for name in CLOUD_CRED_NAMES:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")
    policy = SourcePolicy(tmp_path)
    for name in CLOUD_CRED_NAMES:
        assert not policy.allows(name), name


def test_code_route_refuses_cloud_credentials_for_model(api, tmp_path):
    """Review #52 Important 3: model không đọc được kubeconfig/service-account qua /code (403 ổn định)."""
    token = "Kube7Tok9" + "Qw3Secret"
    root = tmp_path / "cloud creds"
    (root / ".kube").mkdir(parents=True)
    files = {"kubeconfig.yaml": f"users:\n- token: {token}\n",
             ".kube/config": f"users:\n- token: {token}\n",
             "service-account-prod.json": '{"private_key": "' + token + '"}'}
    for name, body in files.items():
        (root / name).write_text(body, encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    server = build_server(root, tmp_path / "appdata")
    for name in files:
        got = api.get(f"/v1/projects/{pid}/code", params={"file": name}, headers=MODEL)
        assert got.status_code == 403, (name, got.text)
        assert got.json()["error"]["code"] == "protected_source", name
        assert token not in got.text, name
        blocked = call(server, "read_code", {"file": name})
        assert blocked.isError is True, name
        assert token not in blocked.content[0].text, name


def test_ai_sources_obey_parent_nested_and_published_exclusions(tmp_path):
    package = tmp_path / "pkg"
    package.mkdir()
    for name in ("safe.py", "other.py", "local.ts", ".Env.debug.ts", "id_ed25519.backup"):
        (package / name).write_text("test fixture", encoding="utf-8")
    (package / ".gitignore").write_text("*.py\n!safe.py\n!local.ts\n!*.ts\n", encoding="utf-8")
    hidden = tmp_path / "hidden"
    hidden.mkdir()
    (hidden / "safe.py").write_text("ignored parent", encoding="utf-8")
    (tmp_path / ".gitignore").write_text("pkg/private*\nhidden/\n!hidden/safe.py\n", encoding="utf-8")
    policy = SourcePolicy(tmp_path, ["pkg/local.ts"])
    assert policy.allows("pkg/safe.py")
    for path in ("pkg/other.py", "pkg/local.ts", "pkg/.Env.debug.ts", "pkg/id_ed25519.backup", "hidden/safe.py"):
        assert not policy.allows(path), path


def test_model_and_mcp_filter_stale_source_and_keep_the_local_graph(api, copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    service = root / "service.py"
    service.write_text(service.read_text(encoding="utf-8") + f"\n# {FAKE_SECRET}\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    prefix = f"/v1/projects/{pid}"
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")

    local = api.get(f"{prefix}/code", params={"file": "service.py"})
    assert local.status_code == 200 and FAKE_SECRET in local.json()["text"]
    blocked = api.get(f"{prefix}/code", params={"file": "service.py"}, headers=MODEL)
    assert blocked.status_code == 403 and blocked.json()["error"]["code"] == "protected_source"
    assert FAKE_SECRET not in blocked.text
    assert api.get(f"{prefix}/code", params={"file": "app.py"}, headers=MODEL).status_code == 200
    hits = api.get(f"{prefix}/search", params={"q": "login"}, headers=MODEL).json()
    assert hits and all(h["node"]["file"] != "service.py" for h in hits)
    assert api.get(f"{prefix}/nodes/service.py%23file", headers=MODEL).status_code == 403
    hood = api.get(f"{prefix}/neighbors", params={"node": ".#repository", "depth": 2}, headers=MODEL)
    assert hood.status_code == 200
    assert all(n["file"] != "service.py" for n in hood.json()["nodes"])
    assert all(not e[key].startswith(("service.py#", "service.py::"))
               for e in hood.json()["edges"] for key in ("source", "target"))
    view = api.get(f"{prefix}/architecture", headers=MODEL).json()
    assert all(block["id"] != "file:service.py" for block in view["blocks"])
    flow_id = api.get(f"{prefix}/flows", params={"q": "login"}).json()["flows"][0]["id"]
    assert api.get(f"{prefix}/flows/{flow_id}", headers=MODEL).status_code == 403
    pack = api.post(f"{prefix}/context", json={"question": "login"})
    assert pack.status_code == 200 and pack.json()["items"]
    assert all(item["code"]["file"] != "service.py" for item in pack.json()["items"])
    assert FAKE_SECRET not in pack.text

    mcp = build_server(root, tmp_path / "appdata")
    rejected = call(mcp, "read_code", {"file": "service.py"})
    assert rejected.isError and FAKE_SECRET not in rejected.content[0].text
    context = payload(call(mcp, "get_context", {"question": "login"}))
    assert context["items"] and all(item["code"]["file"] != "service.py" for item in context["items"])
    assert FAKE_SECRET not in json.dumps(context)
    assert payload(call(mcp, "read_code", {"file": "app.py"}))["text"]


def test_mcp_refuses_questions_about_a_hidden_node(api, copy_fixture, tmp_path):
    root = copy_fixture("flow_app")
    assert api.index(api.open(root)["project_id"])["state"] == "done"
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")
    mcp = build_server(root, tmp_path / "appdata")
    hidden = "service.py::login_user#function"
    for tool, args in [("get_node", {"node_id": hidden}), ("get_neighbors", {"node_id": hidden}),
                       ("get_callers", {"node_id": hidden}), ("tests_for", {"node_id": "service.py::hash_password#function"}),
                       ("shortest_path", {"source": "app.py#file", "target": hidden})]:
        result = call(mcp, tool, args)
        assert result.isError and "test_login" not in result.content[0].text, tool


def test_http_paths_ask_locate_hide_blocked_sources_for_model(api, copy_fixture):
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")
    prefix = f"/v1/projects/{pid}"
    hidden = "service.py::login_user#function"
    assert api.post(f"{prefix}/paths", json={"node_ids": ["app.py#file", hidden]}, headers=MODEL).status_code == 403
    assert api.get(f"{prefix}/locate", params={"file": "service.py", "line": 6}, headers=MODEL).status_code == 403
    assert api.get(f"{prefix}/locate", params={"file": "service.py", "line": 6}).status_code == 200  # người dùng vẫn thấy
    ask = api.post(f"{prefix}/ask", json={"question": "login"}, headers=MODEL)
    assert ask.status_code == 200 and '"service.py' not in ask.text  # test_service.py vẫn được phép


@pytest.mark.parametrize("parent", ["secrets", ".aws"])
def test_sensitive_folder_above_the_project_does_not_block_everything(tmp_path, parent):
    root = tmp_path / parent / "proj"
    (root / "docs").mkdir(parents=True)
    (root / "docs" / "README.md").write_text("# x\n", encoding="utf-8")
    (root / "app.py").write_text("x = 1\n", encoding="utf-8")
    (root / ".aws").mkdir()
    (root / ".aws" / "config").write_text("k\n", encoding="utf-8")
    policy = SourcePolicy(root)
    assert policy.allows("docs/README.md") and policy.allows("app.py")
    assert not policy.allows(".aws/config")


def test_memory_filter_reads_file_paths_containing_hash(tmp_path):
    from nexgraph_engine.analysis.memory import source_filter
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "C#.md").write_text("# Intro\n", encoding="utf-8")
    allows = source_filter(SourcePolicy(tmp_path, ["*.md"]))
    assert not allows("docs/C#.md::Intro#document")
    assert not allows("docs/C#.md#file")


def test_model_code_checks_target_of_indexed_file_after_symlink_swap(api, tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    path = root / "old.py"
    path.write_text("def old():\n    return 1\n", encoding="utf-8")
    hidden = root / ".env.test"
    hidden.write_text(FAKE_SECRET, encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    path.unlink()
    try:
        path.symlink_to(hidden)
    except OSError as exc:
        if os.name == "nt" and exc.winerror == 1314:
            pytest.skip("Windows không cấp quyền tạo symlink tệp")
        raise
    response = api.get(f"/v1/projects/{pid}/code", params={"file": "old.py"}, headers=MODEL)
    assert response.status_code == 403 and FAKE_SECRET not in response.text
    hits = api.get(f"/v1/projects/{pid}/search", params={"q": "old"}, headers=MODEL).json()
    assert hits == []


def test_model_source_never_returns_bytes_from_a_different_open_handle(tmp_path, monkeypatch):
    shown = tmp_path / "allowed.py"
    hidden = tmp_path / ".env.test"
    shown.write_bytes(b"0" * len(FAKE_SECRET))
    hidden.write_text(FAKE_SECRET, encoding="utf-8")
    policy = SourcePolicy(tmp_path)
    selected = policy.resolve("allowed.py")
    original = os.open

    def substituted(path, flags):
        assert path == selected
        return original(hidden, flags)

    monkeypatch.setattr(os, "open", substituted)
    with pytest.raises(ApiError, match="Nguồn bị loại"):
        policy.read("allowed.py", selected)


@pytest.mark.parametrize("name", ["aws_credentials.txt", "secrets/x.md", ".aws/config", "prod.secret.json",
                                  "service-account.json", "keys/server.p12"])
def test_sensitive_names_of_the_reference_detector_are_blocked(tmp_path, name):
    """Cùng tiêu chí với `graphify.detect._is_sensitive` mà W9 dùng: không đưa vào AI dù không có trong .gitignore."""
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("AKIA" + "X" * 16, encoding="utf-8")
    (tmp_path / "src.py").write_text("x = 1\n", encoding="utf-8")
    policy = SourcePolicy(tmp_path)
    assert policy.allows("src.py")
    assert not policy.allows(name)


def _cycle_project(tmp_path):
    root = tmp_path / "cycle app"
    root.mkdir()
    (root / "app.py").write_text("from service import login_user\n\n\ndef main():\n    return login_user({})\n", encoding="utf-8")
    (root / "service.py").write_text("from repo import find_user\n\n\ndef login_user(body):\n    return find_user(body)\n", encoding="utf-8")
    (root / "repo.py").write_text("from service import login_user\n\n\ndef find_user(body):\n    return login_user(body)\n", encoding="utf-8")
    (root / "test_service.py").write_text("from service import login_user\n\n\ndef test_login():\n    assert login_user({}) == {}\n", encoding="utf-8")
    return root


def _names_excluded(text: str) -> bool:
    """Tên `service.py` đứng riêng, không tính `test_service.py`."""
    return re.search(r"(?<![A-Za-z0-9._-])service\.py(?![A-Za-z0-9])", text) is not None


def _wait(api, job_id: str) -> dict:
    import time
    end = time.time() + 20
    while time.time() < end:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.02)
    raise AssertionError("job không kết thúc")


def test_model_audience_hides_excluded_sources_on_every_graph_route(api, tmp_path):
    root = _cycle_project(tmp_path)
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    prefix = f"/v1/projects/{pid}"
    assert api.get(f"{prefix}/cycles").json()["total"] == 1  # người dùng vẫn thấy chu trình
    link = next(link for link in api.get(f"{prefix}/architecture").json()["links"]
                if "service.py" in (link["from"] + link["to"]))
    evidence_params = {"from": link["from"], "to": link["to"]}
    evidence = api.get(f"{prefix}/architecture/evidence", params=evidence_params)
    assert evidence.status_code == 200 and "service.py" in evidence.text
    user_tour = api.get(f"{prefix}/tour").json()
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")
    (root / "service.py").write_text((root / "service.py").read_text(encoding="utf-8") + "\n# đổi\n", encoding="utf-8")
    (root / "repo.py").write_text((root / "repo.py").read_text(encoding="utf-8") + "\n# đổi\n", encoding="utf-8")

    responses = {
        "evidence": api.get(f"{prefix}/architecture/evidence", params=evidence_params, headers=MODEL),
        "changes": api.get(f"{prefix}/changes", headers=MODEL),
        "report": api.get(f"{prefix}/report", headers=MODEL),
        "map": api.get(f"{prefix}/map", headers=MODEL),
        "cycles": api.get(f"{prefix}/cycles", headers=MODEL),
        "tour": api.get(f"{prefix}/tour", headers=MODEL),
    }
    for name, response in responses.items():
        assert response.status_code == 200, (name, response.status_code, response.text[:300])
        assert not _names_excluded(response.text), name
    assert "repo.py" in responses["changes"].text  # chỉ ẩn tệp bị loại, không ẩn cả route
    assert responses["cycles"].json() == {"cycles": [], "total": 0}
    assert len(responses["tour"].json()["steps"]) < len(user_tour["steps"])


def test_model_audience_hides_excluded_sources_in_the_global_graph(api, tmp_path):
    root = _cycle_project(tmp_path)
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    assert _wait(api, api.post("/v1/global/projects", json={"project_id": pid}).json()["job_id"])["state"] == "done"

    def hidden(payload: str) -> bool:
        return any(marker in payload for marker in ('"file":"service.py"', '"id":"service.py'))

    assert hidden(api.get("/v1/global/graph", headers=MODEL).text)  # trước khi loại: graph chung có nó
    assert any(hit["node"]["file"] == "service.py" for hit in api.get("/v1/global/search", params={"q": "login"}, headers=MODEL).json())
    assert hidden(api.get("/v1/global/graph", headers=api.headers).text)  # người dùng vẫn thấy graph chung đầy đủ
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")
    graph = api.get("/v1/global/graph", headers=MODEL)
    assert graph.status_code == 200 and not hidden(graph.text)
    assert graph.json()["nodes"], "graph chung vẫn còn nút của tệp được phép"
    assert all(edge["source"] in {n["id"] for n in graph.json()["nodes"]} for edge in graph.json()["edges"])
    assert all(edge["target"] in {n["id"] for n in graph.json()["nodes"]} for edge in graph.json()["edges"])
    hits = api.get("/v1/global/search", params={"q": "login"}, headers=MODEL).json()
    assert hits and all(hit["node"]["file"] != "service.py" for hit in hits)


def test_model_tour_drops_steps_whose_flow_uses_excluded_sources(api, copy_fixture):
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    steps = api.get(f"/v1/projects/{pid}/tour").json()["steps"]
    assert any("hash_password" in step["body"] for step in steps), steps  # người dùng vẫn thấy
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")
    model = api.get(f"/v1/projects/{pid}/tour", headers=MODEL).json()["steps"]
    assert model and all("hash_password" not in step["body"] and "login_user" not in step["body"]
                         for step in model)
    # TourPanel hiển thị chính `order`, nên sau khi lọc phải đánh số lại 1..n (Minor re-review 23/11).
    assert [step["order"] for step in model] == list(range(1, len(model) + 1))
    assert [step["order"] for step in steps] == list(range(1, len(steps) + 1))


def test_model_code_redacts_indexed_config(api, tmp_path):
    root = tmp_path / "config_project"
    root.mkdir()
    (root / "app.py").write_text("def run(): pass\n")
    (root / "package.json").write_text('{"name":"demo", "api_key":"demo-42-hidden"}')
    pid = api.open(root)["project_id"]
    prefix = f"/v1/projects/{pid}"
    job = api.post(prefix + "/index", json={"include_config": True}).json()
    assert _wait(api, job["job_id"])["state"] == "done"
    params = {"file": "package.json"}
    assert "demo-42-hidden" in api.get(prefix + "/code", params=params).json()["text"]
    model = api.get(prefix + "/code", params=params, headers=MODEL).json()["text"]
    assert "demo" in model and "demo-42-hidden" not in model


def test_stats_and_mcp_graph_stats_filter_through_source_policy(api, tmp_path):
    """A03/A04: `/stats` (audience=model) và MCP `graph_stats(sections=...)` lọc qua `SourcePolicy` trước khi đếm."""
    root = tmp_path / "stats_policy_proj"
    root.mkdir()
    (root / "good.py").write_text("def run():\n    return 1\n", encoding="utf-8")
    (root / "partial.py").write_text("def ok_fn():\n    return 2\n\ndef bad(:\n    pass\n", encoding="utf-8")
    (root / "secret.py").write_text("def secret_fn():\n    return 3\n\ndef bad_sec(:\n    pass\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    prefix = f"/v1/projects/{pid}"

    # Sau khi index mới đưa secret.py vào .gitignore + sửa cả good.py và secret.py
    (root / ".gitignore").write_text("secret.py\n", encoding="utf-8")
    (root / "good.py").write_text("def run():\n    return 10\n", encoding="utf-8")
    (root / "secret.py").write_text("def secret_fn():\n    return 99\n", encoding="utf-8")

    ui_stats = api.get(f"{prefix}/stats").json()
    assert ui_stats["files"] == 3
    assert ui_stats["coverage"]["included"] == 3
    assert ui_stats["coverage"]["partial"] == 2
    assert ui_stats["parse_errors"]["total"] == 2
    assert set(ui_stats["changed_file_paths"]) == {"good.py", "secret.py"}

    model_stats = api.get(f"{prefix}/stats", headers=MODEL).json()
    assert model_stats["files"] == 2
    assert model_stats["coverage"]["included"] == 2
    assert model_stats["coverage"]["partial"] == 1
    assert model_stats["coverage"]["excluded"] == 0
    assert model_stats["parse_errors"]["total"] == 1
    assert "secret.py" not in json.dumps(model_stats)
    assert model_stats["changed_file_paths"] == ["good.py"]

    # MCP graph_stats với sections (kể cả khi có .nexgraph/graph.json) bỏ qua vendor_text và lọc SourcePolicy
    (root / ".nexgraph" / "graph.json").write_text(
        json.dumps({"nodes": [{"id": "n1", "label": "good.py", "source_file": "good.py"}], "links": []}),
        encoding="utf-8",
    )
    (root / ".nexgraph" / "legacy-build").unlink(missing_ok=True)
    mcp = build_server(root, tmp_path / "appdata")
    sec_out = payload(call(mcp, "graph_stats", {"sections": ["coverage", "freshness", "health", "stats"]}))
    assert sec_out["coverage"] == model_stats["coverage"]
    assert sec_out["parse_errors"] == model_stats["parse_errors"]
    assert sec_out["freshness"]["changed_file_paths"] == ["good.py"]
    assert sec_out["health"]["parse_error_count"] == 1
    assert sec_out["stats"]["files"] == 2
    assert "secret.py" not in json.dumps(sec_out)


def test_model_graph_blocks_extended_node_refs_and_path_fields(tmp_path):
    """ModelGraph chặn cả target_id/node_id/source_id/caller_id và source_file/target_file/caller_file."""
    from nexgraph_engine.analysis.query.model_view import ModelGraph
    from nexgraph_engine.core.ids import node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import FileRec, Node

    root = tmp_path / "mg_ext"
    (root / "secret").mkdir(parents=True)
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "ok.py").write_text("def ok(): pass\n", encoding="utf-8")
    (root / "secret" / "s.py").write_text("def sec(): pass\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "mg.db")
    try:
        store = GraphStore(conn)
        store.init_project("mg_ext", False)
        run_id = store.begin_run(files_total=2)
        store.add_file(run_id, FileRec("ok.py", "python", 10, 1, "a" * 64))
        store.add_file(run_id, FileRec("secret/s.py", "python", 10, 1, "b" * 64))
        ok_id = node_id("ok.py", "ok", NodeKind.FUNCTION)
        sec_id = node_id("secret/s.py", "sec", NodeKind.FUNCTION)
        store.add_nodes([
            Node(ok_id, NodeKind.FUNCTION, "ok", "ok", file="ok.py", line_start=1, line_end=1),
            Node(sec_id, NodeKind.FUNCTION, "sec", "sec", file="secret/s.py", line_start=1, line_end=1),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=2, files_total=2)
        store.commit()

        mg = ModelGraph(store, root)
        payload_in = {
            "items": [
                {"target_id": sec_id},
                {"node_id": sec_id},
                {"source_id": sec_id},
                {"caller_id": sec_id},
                {"callee_id": sec_id},
                {"via_target_id": sec_id},
                {"path_ids": [ok_id, sec_id]},
                {"source_file": "secret/s.py"},
                {"target_file": "secret/s.py"},
                {"caller_file": "secret/s.py"},
                {"callee_file": "secret/s.py"},
                {"via_file": "secret/s.py"},
                {"target_id": ok_id, "caller_file": "ok.py", "via_target_id": ok_id, "path_ids": [ok_id]},
            ],
            "incompatible_calls": [
                {"caller_id": sec_id, "caller_file": "secret/s.py", "callee_id": ok_id, "callee_file": "ok.py"},
                {"caller_id": ok_id, "caller_file": "ok.py", "callee_id": sec_id, "callee_file": "secret/s.py"},
                {"caller_id": ok_id, "caller_file": "ok.py", "callee_id": ok_id, "callee_file": "ok.py"},
            ],
        }
        assert mg.filter(payload_in) == {
            "items": [{"target_id": ok_id, "caller_file": "ok.py", "via_target_id": ok_id, "path_ids": [ok_id]}],
            "incompatible_calls": [{"caller_id": ok_id, "caller_file": "ok.py", "callee_id": ok_id, "callee_file": "ok.py"}],
        }
    finally:
        conn.close()


def test_mcp_stats_resource_report_and_explore_respect_source_policy_and_zero_calls(api, tmp_path):
    """Kiểm `nexgraph://stats`, `/report` (model), `explore(..., source=...)` và `call_resolution_rate is None` khi 0 calls."""
    import asyncio
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.analysis.query.explore import explore
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.core.schema.db import open_graph_db

    root = tmp_path / "source_policy_surfaces"
    root.mkdir()
    (root / "clean.py").write_text("def run_clean():\n    return 1\n", encoding="utf-8")
    (root / "secret.py").write_text("def hidden_fn():\n    return secret_unknown()\n\ndef broken_sec(:\n    pass\n", encoding="utf-8")
    # Tệp chỉ có comment -> không có nút biểu tượng nào trong SQLite -> unmapped_files
    (root / "empty_sec.py").write_text("# secret empty\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    prefix = f"/v1/projects/{pid}"

    (root / ".gitignore").write_text("secret.py\nempty_sec.py\n", encoding="utf-8")
    (root / "secret.py").write_text("def hidden_fn():\n    return 999\n\ndef broken_sec(:\n    pass\n", encoding="utf-8")

    # 1. /stats với MODEL khi toàn bộ calls bị lọc bởi SourcePolicy -> call_resolution_rate là None (không phải 1.0)
    model_stats = api.get(f"{prefix}/stats", headers=MODEL).json()
    assert model_stats["call_resolution_rate"] is None
    assert model_stats["parse_errors"]["total"] == 0
    assert model_stats["changed_file_paths"] == []
    assert "secret.py" not in model_stats["unmapped_files"]
    assert "empty_sec.py" not in model_stats["unmapped_files"]

    # 2. /report với MODEL -> freshness.changed_file_paths tôn trọng SourcePolicy
    model_report = api.get(f"{prefix}/report", headers=MODEL).json()
    assert model_report["freshness"]["changed_file_paths"] == []

    # 3. nexgraph://stats resource tôn trọng SourcePolicy
    mcp = build_server(root, tmp_path / "appdata_res")
    res_contents = asyncio.run(mcp.read_resource("nexgraph://stats"))
    res_stats = json.loads(res_contents[0].content)
    assert res_stats["files"] == 1
    assert res_stats["call_resolution_rate"] is None
    assert res_stats["parse_errors"]["total"] == 0
    assert res_stats["changed_file_paths"] == []
    assert "secret.py" not in json.dumps(res_stats)
    assert "empty_sec.py" not in json.dumps(res_stats)

    # 4. explore(..., source=SourcePolicy) không coi đồ thị cũ vì tệp bị loại trừ thay đổi
    from nexgraph_engine.analysis.changes.freshness import freshness as raw_freshness

    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        store = GraphStore(conn)
        assert raw_freshness(store, root)["stale"] is True
        policy = SourcePolicy(root, store.last_exclude())
        filtered_exp = explore(store, root, "run_clean", source=policy)
        assert filtered_exp["stale"] is False
    finally:
        conn.close()


def test_explore_and_mcp_ui_anchors_strictly_filter_source_policy_and_model_graph(api, tmp_path):
    """J01: ui_anchors trỏ tệp bị loại, path traversal, nút giả hoặc luồng chạm nguồn bị loại không được rò hay seed RRF."""
    from nexgraph_engine.analysis.query.explore import clear_session, explore
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore

    clear_session()
    root = tmp_path / "ui_anchor_policy_proj"
    (root / "secret").mkdir(parents=True)
    (root / "public.py").write_text(
        "from secret.hidden import secret_fn\n\n"
        "def public_entry():\n"
        "    return secret_fn()\n\n"
        "def public_only():\n"
        "    return 1\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text(
        f"# {FAKE_SECRET}\n"
        "def secret_fn():\n"
        "    return 42\n\n"
        "def secret_only():\n"
        "    return 99\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    prefix = f"/v1/projects/{pid}"
    flows = api.get(f"{prefix}/flows").json()["flows"]
    blocked_flow_id = next(
        fl["id"] for fl in flows
        if "public_entry" in (fl.get("name") or "") or fl["entry"]["file"] == "public.py"
    )

    # Thu hồi secret/ qua .gitignore sau khi index
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    blocked_anchors = [
        {"kind": "file", "file": "secret/hidden.py", "line": 5},
        {"kind": "file", "file": "../outside.py", "line": 1},
        {"kind": "node", "node_id": "secret/hidden.py::secret_only#function"},
        {"kind": "node", "node_id": "public.py::does_not_exist#function"},
        {"kind": "flow", "flow_id": blocked_flow_id},
    ]

    # 1. Toàn bộ ui_anchors bị loại + câu query không khớp FTS -> rỗng, không seed RRF, không rò đường dẫn bị chặn
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        store = GraphStore(conn)
        policy = SourcePolicy(root, store.last_exclude())
        early = explore(store, root, "explain this", source=policy, ui_anchors=blocked_anchors)
        assert early["items"] == []
        assert early["pointers"] == []
        assert early["flows"] == []
        assert early["anchors"] == []
        assert early["dropped_ui_anchors"] == len(blocked_anchors)
        dumped_early = json.dumps(early)
        for leaked in ("secret/hidden.py", "secret_only", "outside.py", "does_not_exist", FAKE_SECRET, f"flow:{blocked_flow_id}"):
            assert leaked not in dumped_early

        # 2. Hỗn hợp: 1 anchor hợp lệ + toàn bộ anchor bị loại -> chỉ anchor hợp lệ tham gia RRF
        mixed = explore(
            store,
            root,
            "",
            source=policy,
            ui_anchors=[
                *blocked_anchors,
                {"kind": "node", "node_id": "public.py::public_only#function"},
            ],
        )
        assert mixed["anchors"] == ["public.py:6"]
        assert mixed["dropped_ui_anchors"] == len(blocked_anchors)
        assert mixed["items"][0]["node"]["id"] == "public.py::public_only#function"
        assert "anchor" in mixed["items"][0]["reasons"]
        assert all(it["node"]["file"] == "public.py" for it in mixed["items"])
        assert mixed["flows"] == []
        dumped_mixed = json.dumps(mixed)
        for leaked in ("secret/hidden.py", "secret_only", "outside.py", "does_not_exist", FAKE_SECRET, f"flow:{blocked_flow_id}"):
            assert leaked not in dumped_mixed
    finally:
        conn.close()

    # 3. MCP nexgraph_explore & HTTP /explore + /context thực thi cùng quy tắc
    mcp = build_server(root, tmp_path / "appdata_ui_anchors")
    mcp_res = payload(call(mcp, "nexgraph_explore", {
        "query": "explain",
        "format": "json",
        "ui_anchors": blocked_anchors,
    }))
    assert mcp_res["items"] == [] and mcp_res["anchors"] == []
    assert mcp_res["dropped_ui_anchors"] == len(blocked_anchors)
    assert "secret/hidden.py" not in json.dumps(mcp_res)

    # Query rỗng + toàn bộ anchor bị chặn -> ToolError không rò đường dẫn
    empty_blocked = call(mcp, "nexgraph_explore", {
        "query": "",
        "format": "json",
        "ui_anchors": blocked_anchors,
    })
    assert empty_blocked.isError is True
    assert "secret/hidden.py" not in empty_blocked.content[0].text

    http_res = api.post(
        f"{prefix}/explore",
        json={
            "query": "",
            "format": "json",
            "ui_anchors": [*blocked_anchors, {"kind": "file", "file": "public.py", "line": 6}],
        },
        headers=MODEL,
    )
    assert http_res.status_code == 200
    body = http_res.json()
    assert body["anchors"] == ["public.py:6"]
    assert body["dropped_ui_anchors"] == len(blocked_anchors)
    assert "secret/hidden.py" not in json.dumps(body)


def test_context_explain_never_leaks_source_policy_blocked_files(api, copy_fixture, tmp_path):
    """G020 J04: explain & what-if exclude chỉ báo nguồn được SourcePolicy cho phép, không rò tệp bị chặn."""
    from nexgraph_engine.analysis.query.context import build_context
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = copy_fixture("flow_app")
    service = root / "service.py"
    service.write_text(service.read_text(encoding="utf-8") + f"\n# {FAKE_SECRET}\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("service.py\n", encoding="utf-8")

    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        store = GraphStore(conn)
        policy = SourcePolicy(root, store.last_exclude())
        out = build_context(
            store,
            root,
            "login password",
            explain=True,
            exclude=["app.py", "service.py"],
            source=policy,
            token_budget=4000,
        )
        dumped = json.dumps(out)
        assert FAKE_SECRET not in dumped
        assert not _names_excluded(dumped)
        # app.py được phép bởi SourcePolicy nhưng bị loại do mô phỏng exclude.
        assert any(ex.get("file") == "app.py" for ex in out["explanation"]["excluded"])
    finally:
        conn.close()


def test_tests_for_and_impact_never_leak_blocked_caller_in_scope_traversed(api, tmp_path):
    """G016: caller trong tệp bị .gitignore/loại trừ KHÔNG bao giờ lộ trong coverage.scope_traversed.covered_node_ids."""
    from nexgraph_engine.analysis.impact.analyze import assess_test_coverage, impact_for_anchor, tests_for
    from nexgraph_engine.analysis.query.model_view import ModelGraph
    from nexgraph_engine.core.ids import node_id
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.graph_store import GraphStore

    root = tmp_path / "scope_traversed_policy"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "tests").mkdir(parents=True)

    (root / "src" / "pub.py").write_text("def target_fn():\n    return 1\n", encoding="utf-8")
    (root / "src" / "open_caller.py").write_text(
        "from src.pub import target_fn\n\ndef open_wrap():\n    return target_fn()\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden_caller.py").write_text(
        "from src.pub import target_fn\n\ndef secret_wrap():\n    return target_fn()\n",
        encoding="utf-8",
    )
    (root / "tests" / "test_pub.py").write_text(
        "from src.open_caller import open_wrap\n\ndef test_open():\n    assert open_wrap() == 1\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    target_id = node_id("src/pub.py", "target_fn", NodeKind.FUNCTION)
    open_caller_id = node_id("src/open_caller.py", "open_wrap", NodeKind.FUNCTION)
    secret_caller_id = node_id("secret/hidden_caller.py", "secret_wrap", NodeKind.FUNCTION)

    # 1. HTTP GET /tests-for?include_paths=true với MODEL header
    r_tests = api.get(
        f"/v1/projects/{pid}/tests-for",
        params={"node_id": target_id, "include_paths": "true"},
        headers=MODEL,
    )
    assert r_tests.status_code == 200
    t_scope = r_tests.json()["coverage"]["scope_traversed"]
    assert secret_caller_id not in t_scope["covered_node_ids"]
    assert "secret/hidden_caller.py" not in json.dumps(r_tests.json())
    assert target_id in t_scope["covered_node_ids"]
    assert open_caller_id in t_scope["covered_node_ids"]
    assert t_scope["covered_nodes_count"] == len(t_scope["covered_node_ids"])

    # 2. HTTP POST /impact với anchor + MODEL header
    r_impact = api.post(
        f"/v1/projects/{pid}/impact",
        json={"anchor": {"file": "src/pub.py", "line": 1}},
        headers=MODEL,
    )
    assert r_impact.status_code == 200
    i_scope = r_impact.json()["coverage"]["scope_traversed"]
    assert secret_caller_id not in i_scope["covered_node_ids"]
    assert "secret/hidden_caller.py" not in json.dumps(r_impact.json())
    assert i_scope["covered_nodes_count"] == len(i_scope["covered_node_ids"])

    # 3. Kiểm tra trực tiếp tests_for, assess_test_coverage, impact_for_anchor và ModelGraph.filter
    conn = open_graph_db(root / ".nexgraph" / "graph.db", read_only=True)
    try:
        store = GraphStore(conn)
        policy = SourcePolicy(root, store.last_exclude())
        raw_res = tests_for(conn, target_id, include_paths=True, root=root)
        assert secret_caller_id in raw_res["coverage"]["scope_traversed"]["covered_node_ids"]

        pol_res = tests_for(conn, target_id, include_paths=True, root=root, source=policy)
        assert secret_caller_id not in pol_res["coverage"]["scope_traversed"]["covered_node_ids"]
        assert pol_res["coverage"]["scope_traversed"]["covered_nodes_count"] == len(
            pol_res["coverage"]["scope_traversed"]["covered_node_ids"]
        )

        # assess_test_coverage lọc lại scope_traversed nếu nhận input chưa lọc
        re_cov = assess_test_coverage(conn, root=root, source=policy, scope_traversed=raw_res["coverage"]["scope_traversed"])
        assert secret_caller_id not in re_cov["scope_traversed"]["covered_node_ids"]
        assert re_cov["scope_traversed"]["covered_nodes_count"] == len(re_cov["scope_traversed"]["covered_node_ids"])

        # impact_for_anchor(root=None) vẫn lọc qua source
        anc_res = impact_for_anchor(store, node_id=target_id, source=policy)
        assert secret_caller_id not in anc_res["coverage"]["scope_traversed"]["covered_node_ids"]

        # ModelGraph.filter chặn dict chứa covered_node_ids bị loại
        mg = ModelGraph(store, root, source=policy)
        filtered = mg.filter({"coverage": raw_res["coverage"], "ok": True})
        assert secret_caller_id not in json.dumps(filtered)
        assert "scope_traversed" not in filtered["coverage"]
    finally:
        conn.close()


def test_m24_recall_investigation_evidence_claim_and_verify_claims_source_policy(api, tmp_path):
    """M2.4: SourcePolicy và shared=False lọc sạch qua recall(scope='investigation'), get_evidence(claim=...), verify_changes(claims=...)."""
    root = tmp_path / "m24_sec"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "src" / "pub.py").write_text("def pub_fn():\n    return 42\n", encoding="utf-8")
    (root / "secret" / "hidden.py").write_text("def secret_fn():\n    return 99\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    app_dir = api.client.app.state.services.data_dir
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={
            "id": "inv-shared",
            "title": "Public + Secret evidence",
            "shared": True,
            "evidence": [
                {"id": "ev-pub", "role": "supporting", "file": "src/pub.py", "line": 1},
                {"id": "ev-sec", "role": "supporting", "file": "secret/hidden.py", "line": 1},
            ],
        },
    ).status_code == 200
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={"id": "inv-priv", "title": "Private note", "shared": False},
    ).status_code == 200

    server = build_server(root, app_dir)
    recalled = payload(call(server, "recall", {"scope": "investigation"}))
    assert [it["id"] for it in recalled["investigations"]] == ["inv-shared"]
    assert [e["file"] for e in recalled["investigations"][0]["evidence"]] == ["src/pub.py"]
    assert "secret/hidden.py" not in json.dumps(recalled)

    # get_evidence(claim=...) với trích dẫn secret bị loại bởi SourcePolicy
    claim = {"claim_id": "c-sec", "text": "secret_fn returns 99", "citations": [{"file": "secret/hidden.py", "line": 2}]}
    ev_mcp = payload(call(server, "get_evidence", {"claim": claim}))
    assert ev_mcp["anchor_valid"] is False
    assert ev_mcp["claim_role"] == "unknown"
    assert "secret/hidden.py" not in json.dumps(ev_mcp)

    # verify_changes(claims=...) với trích dẫn secret bị đánh dấu question_open & không lộ file bí mật
    ver_http = api.post(f"/v1/projects/{pid}/verify", json={"claims": [claim]}, headers=MODEL)
    assert ver_http.status_code == 200
    assert ver_http.json()["claim_verification"]["question_open"] is True
    assert "secret/hidden.py" not in json.dumps(ver_http.json())

    # HTTP /study/investigations lưu bền session_id và từ chối status="closed" khi thiếu bằng chứng / còn câu hỏi mở
    r_sess = api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={
            "id": "inv-http-sess",
            "title": "Điều tra theo session",
            "session_id": "sess-ui-42",
            "status": "open",
            "evidence": [{"id": "ev-pub", "role": "supporting", "file": "src/pub.py", "line": 1}],
        },
    )
    assert r_sess.status_code == 200, r_sess.text
    assert r_sess.json()["session_id"] == "sess-ui-42"
    listed = api.get(f"/v1/projects/{pid}/study/investigations").json()["items"]
    assert any(it["id"] == "inv-http-sess" and it["session_id"] == "sess-ui-42" for it in listed)

    # Từ chối session_id rỗng/quá dài và status="closed" khi còn câu hỏi mở / thiếu supporting
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={"id": "inv-bad-sid", "title": "Bad", "session_id": "   "},
    ).status_code == 400
    assert api.client.put(
        f"/v1/projects/{pid}/study/investigations/inv-http-sess",
        headers=api.headers,
        json={
            "title": "Đóng sớm khi còn câu hỏi mở",
            "status": "closed",
            "evidence": [{"id": "ev-pub", "role": "supporting", "file": "src/pub.py", "line": 1}],
            "questions": [{"id": "q-open", "text": "Chưa xong", "open": True}],
            "expected_version": 1,
        },
    ).status_code == 400
    assert api.post(
        f"/v1/projects/{pid}/study/investigations",
        json={"id": "inv-closed-empty", "title": "Không bằng chứng", "status": "closed"},
    ).status_code == 400
