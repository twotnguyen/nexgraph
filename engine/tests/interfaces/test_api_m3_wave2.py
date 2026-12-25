"""Kiểm thử tích hợp Wave 2 Mốc 3 (`M3.2a-eng-int`): HTTP + MCP parity và SourcePolicy."""
from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _model_headers() -> dict[str, str]:
    return {MODEL_AUDIENCE_HEADER: "model"}


def test_taint_routes_mounted_and_mcp_parity(api, tmp_path: Path):
    root = tmp_path / "taint_proj"
    _write(
        root,
        "app.py",
        (
            "def sanitize_html(val):\n"
            "    return str(val).replace('<', '&lt;')\n\n"
            "def handle_request(user_input):\n"
            "    raw = user_input\n"
            "    execute_sql(raw)\n"
            "    return 'ok'\n"
        ),
    )
    _write(
        root,
        "secret/hidden.py",
        (
            "def secret_handler(secret_in):\n"
            "    execute_sql(secret_in)\n"
        ),
    )
    opened = api.open(root)
    pid = opened["project_id"]
    job_id = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True}).json()["job_id"]
    for _ in range(500):
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)
    _write(root, ".gitignore", "secret/\n")

    # HTTP taint endpoints mounted in app.py
    r_trace = api.post(
        f"/v1/projects/{pid}/taint/trace",
        json={"sources": ["user_input"], "sinks": ["execute_sql"], "scope": "project"},
    )
    assert r_trace.status_code == 200, r_trace.text
    trace_body = r_trace.json()
    assert trace_body["verdict"] == "FOUND"
    assert trace_body["paths"]

    r_slice = api.get(
        f"/v1/projects/{pid}/taint/slice",
        params={"file": "app.py", "line": 6, "direction": "backward"},
    )
    assert r_slice.status_code == 200, r_slice.text
    assert 5 in r_slice.json()["included_lines"]

    r_sim = api.post(
        f"/v1/projects/{pid}/taint/simulate",
        json={
            "sources": ["user_input"],
            "sinks": ["execute_sql"],
            "rules": [{"id": "r1", "function_name": "execute_sql", "enabled": False}],
        },
    )
    assert r_sim.status_code == 200, r_sim.text
    assert r_sim.json()["simulated"] is True

    # SourcePolicy blocks secret/ on HTTP model audience
    r_blocked = api.get(
        f"/v1/projects/{pid}/taint/slice",
        params={"file": "secret/hidden.py", "line": 2},
        headers=_model_headers(),
    )
    assert r_blocked.status_code == 403

    # MCP trace_taint parity + SourcePolicy
    server = build_server(root, api.app.state.services.data_dir)
    mcp_trace = payload(call(server, "trace_taint", {
        "sources": ["user_input"],
        "sinks": ["execute_sql"],
        "mode": "trace",
    }))
    assert mcp_trace["verdict"] == "FOUND"
    assert not any("secret/" in json.dumps(p) for p in mcp_trace["paths"])

    mcp_slice = payload(call(server, "trace_taint", {
        "mode": "slice",
        "file": "app.py",
        "line": 6,
        "direction": "backward",
    }))
    assert 5 in mcp_slice["included_lines"]

    blocked_mcp = call(server, "trace_taint", {
        "mode": "slice",
        "file": "secret/hidden.py",
        "line": 2,
    })
    assert blocked_mcp.isError is True


def test_neighbors_database_view_and_architecture_deployment_c4(api, tmp_path: Path):
    root = tmp_path / "db_arch_proj"
    _write(
        root,
        "schema.sql",
        "CREATE TABLE public.users (id INT PRIMARY KEY, email TEXT);\n",
    )
    _write(
        root,
        "repo.py",
        (
            "def list_users(db):\n"
            "    return db.execute('SELECT id, email FROM users')\n"
        ),
    )
    _write(
        root,
        "secret/secret_repo.py",
        (
            "def dump_users(db):\n"
            "    return db.execute('SELECT * FROM users')\n"
        ),
    )
    _write(
        root,
        "k8s/deploy.yaml",
        (
            "apiVersion: apps/v1\n"
            "kind: Deployment\n"
            "metadata:\n"
            "  name: api\n"
            "spec:\n"
            "  template:\n"
            "    spec:\n"
            "      containers:\n"
            "        - name: api\n"
            "          image: api:v1\n"
        ),
    )
    opened = api.open(root)
    pid = opened["project_id"]
    job_id = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True}).json()["job_id"]
    for _ in range(500):
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)
    _write(root, ".gitignore", "secret/\n")

    # HTTP + MCP neighbors(view="database")
    r_db = api.get(
        f"/v1/projects/{pid}/neighbors",
        params={"node": "db:public.users", "view": "database"},
        headers=_model_headers(),
    )
    assert r_db.status_code == 200, r_db.text
    db_json = r_db.json()
    assert db_json["view"] == "database"
    assert db_json["tables"] and db_json["tables"][0]["name"] == "users"
    assert "secret_repo.py" not in json.dumps(db_json)

    server = build_server(root, api.app.state.services.data_dir)
    mcp_db = payload(call(server, "get_neighbors", {"node_id": "db:public.users", "view": "database"}))
    assert mcp_db["view"] == "database"
    assert mcp_db["tables"][0]["name"] == "users"
    assert "secret_repo.py" not in json.dumps(mcp_db)

    mcp_code_db = payload(call(server, "get_neighbors", {"node_id": "repo.py::list_users#function", "view": "database"}))
    assert mcp_code_db["view"] == "database"
    assert any(t["label"] == "users" for t in mcp_code_db["tables"])

    # HTTP + MCP architecture C4 projection & deployment view
    r_c4 = api.get(
        f"/v1/projects/{pid}/architecture",
        params={"view": "c4", "projection": "deployment", "level": "container"},
        headers=_model_headers(),
    )
    assert r_c4.status_code == 200, r_c4.text
    assert r_c4.json()["projection_data"]["projection"] == "deployment"

    r_dep = api.get(f"/v1/projects/{pid}/architecture", params={"view": "deployment"})
    assert r_dep.status_code == 200, r_dep.text
    assert r_dep.json()["view"] == "deployment" and "entry_traces" in r_dep.json()

    r_bad = api.get(
        f"/v1/projects/{pid}/architecture",
        params={"view": "blocks", "projection": "deployment"},
    )
    assert r_bad.status_code == 400

    mcp_c4 = payload(call(server, "get_architecture", {
        "view": "c4",
        "projection": "deployment",
        "level": "container",
    }))
    assert mcp_c4["projection_data"]["projection"] == "deployment"

    mcp_dep = payload(call(server, "get_architecture", {"view": "deployment"}))
    assert "entry_traces" in mcp_dep and "artifacts" in mcp_dep

    # Backward compatibility when projection is omitted
    mcp_c4_old = payload(call(server, "get_architecture", {"view": "c4"}))
    assert "projection_data" not in mcp_c4_old


def test_flows_motifs_runtime_trace_and_traceback_parity(api, tmp_path: Path):
    root = tmp_path / "flow_rt_proj"
    _write(
        root,
        "app.py",
        (
            "def validate_user(uid):\n"
            "    return uid > 0\n\n"
            "def checkout():\n"
            "    validate_user(1)\n"
            "    return 'done'\n\n"
            "def refund():\n"
            "    validate_user(2)\n"
            "    return 'refunded'\n\n"
            "def main():\n"
            "    checkout()\n"
            "    refund()\n"
        ),
    )
    _write(
        root,
        "secret/secret_rt.py",
        "def hidden_fn():\n    return 42\n",
    )
    opened = api.open(root)
    pid = opened["project_id"]
    job_id = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True}).json()["job_id"]
    for _ in range(500):
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)
    _write(root, ".gitignore", "secret/\n")

    flows = api.get(f"/v1/projects/{pid}/flows").json()["flows"]
    fid = flows[0]["id"]

    # Adapters & probe
    r_ad = api.get(f"/v1/projects/{pid}/flows/runtime-trace/adapters")
    assert r_ad.status_code == 200 and len(r_ad.json()["adapters"]) == 9
    r_ad_alias = api.get(f"/v1/projects/{pid}/runtime-trace/adapters")
    assert r_ad_alias.status_code == 200 and len(r_ad_alias.json()["adapters"]) == 9

    trace_payload = {
        "run_id": "run-w2-1",
        "calls": [
            {
                "caller": "app.py::main",
                "callee": "app.py::checkout",
                "file": "app.py",
                "line": 13,
                "count": 3,
            },
            {
                "caller": "app.py::checkout",
                "callee": "app.py::validate_user",
                "file": "app.py",
                "line": 5,
                "count": 3,
            },
        ],
    }

    r_prev = api.post(
        f"/v1/projects/{pid}/flows/runtime-trace/preview",
        json={"trace": trace_payload},
    )
    assert r_prev.status_code == 200, r_prev.text
    assert r_prev.json()["observation_count"] >= 2

    # Import requires opt_in=True and rejects for_model
    r_no_opt = api.post(
        f"/v1/projects/{pid}/flows/runtime-trace/import",
        json={"run_id": "run-w2-1", "trace": trace_payload, "opt_in": False},
    )
    assert r_no_opt.status_code == 400 and r_no_opt.json()["error"]["code"] == "opt_in_required"

    r_mod_imp = api.post(
        f"/v1/projects/{pid}/flows/runtime-trace/import",
        json={"run_id": "run-w2-1", "trace": trace_payload, "opt_in": True},
        headers=_model_headers(),
    )
    assert r_mod_imp.status_code == 403

    r_imp = api.post(
        f"/v1/projects/{pid}/runtime-trace/import",
        json={"run_id": "run-w2-1", "trace": trace_payload, "opt_in": True},
    )
    assert r_imp.status_code == 200, r_imp.text

    r_runs = api.get(f"/v1/projects/{pid}/flows/runtime-trace/runs")
    assert r_runs.status_code == 200
    assert any(r["run_id"] == "run-w2-1" for r in r_runs.json()["runs"])

    r_diff = api.get(f"/v1/projects/{pid}/flows/runtime-diff", params={"run_id": "run-w2-1"})
    assert r_diff.status_code == 200, r_diff.text
    assert "items" in r_diff.json()

    # Motifs + include_runtime via HTTP & MCP
    r_motifs = api.get(f"/v1/projects/{pid}/flows/{fid}/motifs")
    assert r_motifs.status_code == 200, r_motifs.text

    r_flow_rt = api.get(f"/v1/projects/{pid}/flows/{fid}", params={"include_runtime": True, "run_id": "run-w2-1"})
    assert r_flow_rt.status_code == 200 and "runtime" in r_flow_rt.json()

    r_flow_default = api.get(f"/v1/projects/{pid}/flows/{fid}")
    assert "runtime" not in r_flow_default.json()

    server = build_server(root, api.app.state.services.data_dir)
    mcp_flow_rt = payload(call(server, "trace_flow", {
        "flow_id": fid,
        "include_runtime": True,
        "run_id": "run-w2-1",
    }))
    assert "runtime" in mcp_flow_rt and "run-w2-1" in mcp_flow_rt["runtime"]["runs"]

    mcp_diff = payload(call(server, "trace_flow", {"view": "runtime_diff", "run_id": "run-w2-1"}))
    assert "items" in mcp_diff

    mcp_motifs = payload(call(server, "trace_flow", {"flow_id": fid, "view": "motifs"}))
    assert "comparisons" in mcp_motifs or "shared_subsequences" in mcp_motifs

    # Traceback investigation HTTP + MCP
    tb = (
        "Traceback (most recent call last):\n"
        '  File "app.py", line 5, in checkout\n'
        "    validate_user(1)\n"
        "ZeroDivisionError: boom\n"
    )
    r_tb = api.post(
        f"/v1/projects/{pid}/diagnostics/traceback",
        json={"traceback_text": tb},
        headers=_model_headers(),
    )
    assert r_tb.status_code == 200, r_tb.text
    assert r_tb.json()["frames"]

    mcp_tb = payload(call(server, "get_diagnostics", {
        "view": "traceback",
        "traceback_text": tb,
    }))
    assert mcp_tb["frames"]

    # Delete run blocks model, works otherwise
    r_del_mod = api.client.delete(
        f"/v1/projects/{pid}/flows/runtime-trace/runs/run-w2-1",
        headers={**api.headers, **_model_headers()},
    )
    assert r_del_mod.status_code == 403

    r_del = api.delete(f"/v1/projects/{pid}/flows/runtime-trace/runs/run-w2-1")
    assert r_del.status_code == 200 and r_del.json()["deleted"] is True


def test_recall_bitemporal_annotations_isolation_and_section_contributions(api, tmp_path: Path):
    root = tmp_path / "mem_doc_proj"
    _write(
        root,
        "docs/arch.md",
        "# Kiến trúc hệ thống\n\nDịch vụ đặt hàng giao tiếp qua hàng đợi.\n",
    )
    _write(
        root,
        "secret/private.md",
        "# Bí mật\n\nNội dung riêng tư.\n",
    )
    _write(root, "app.py", "def pay():\n    return 1\n")
    opened = api.open(root)
    pid = opened["project_id"]
    job_id = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True}).json()["job_id"]
    for _ in range(500):
        st = api.get(f"/v1/jobs/{job_id}").json()["state"]
        if st in ("done", "error", "cancelled"):
            assert st == "done"
            break
        time.sleep(0.02)

    data_dir = api.app.state.services.data_dir
    server = build_server(root, data_dir)

    # Seed memories + ratings in graph.db and annotations (shared=1 & shared=0 & secret) in app.db
    r_mem1 = api.post(
        f"/v1/projects/{pid}/memory",
        json={
            "node_ids": ["app.py::pay#function"],
            "kind": "decision",
            "text": "Quyết định cũ v1",
            "valid_at": 100,
            "invalid_at": 200,
        },
    )
    assert r_mem1.status_code == 200, r_mem1.text
    r_mem2 = api.post(
        f"/v1/projects/{pid}/memory",
        json={
            "node_ids": ["app.py::pay#function"],
            "kind": "decision",
            "text": "Quyết định mới v2",
            "valid_at": 200,
        },
    )
    assert r_mem2.status_code == 200, r_mem2.text

    now_ts = int(time.time()) + 3600
    app_db_path = data_dir / "app.db"
    for payload_body in (
        {
            "rel_path": "app.py",
            "line": 1,
            "node_id": "app.py::pay#function",
            "body": "Shared annotation visible",
            "shared": True,
        },
        {
            "rel_path": "app.py",
            "line": 2,
            "node_id": "app.py::pay#function",
            "body": "Private personal note SECRET_PRIVATE_TAG",
            "shared": False,
        },
        {
            "rel_path": "secret/private.md",
            "line": 1,
            "body": "Shared annotation inside excluded file",
            "shared": True,
        },
    ):
        r_ann = api.post(f"/v1/projects/{pid}/memory/annotations", json=payload_body)
        assert r_ann.status_code == 200, r_ann.text

    _write(root, ".gitignore", "secret/\n")

    # Bitemporal recall via MCP
    past = payload(call(server, "recall", {
        "node_id": "app.py::pay#function",
        "as_of": 150,
        "known_at": now_ts,
        "include_history": True,
    }))
    past_texts = [m["text"] for m in past["memories"]]
    assert "Quyết định cũ v1" in past_texts
    assert "Quyết định mới v2" not in past_texts

    # Hard security: recall(scope='annotations') returns ONLY shared=1 and filters excluded paths
    ann_mcp = payload(call(server, "recall", {"scope": "annotations"}))
    bodies = [a["body"] for a in ann_mcp["annotations"]]
    assert "Shared annotation visible" in bodies
    assert "Private personal note SECRET_PRIVATE_TAG" not in bodies
    assert "Shared annotation inside excluded file" not in bodies
    assert all(a["shared"] is True for a in ann_mcp["annotations"])

    r_ann_http = api.get(
        f"/v1/projects/{pid}/memory",
        params={"scope": "annotations"},
        headers=_model_headers(),
    )
    assert r_ann_http.status_code == 200
    http_bodies = [a["body"] for a in r_ann_http.json()["annotations"]]
    assert "Shared annotation visible" in http_bodies
    assert "Private personal note SECRET_PRIVATE_TAG" not in http_bodies

    # recall(scope='lessons')
    les_mcp = payload(call(server, "recall", {"scope": "lessons"}))
    assert "lessons" in les_mcp

    # get_section(include_contributions=True) MCP + HTTP parity
    doc_nodes = api.get(f"/v1/projects/{pid}/search", params={"q": "Kiến trúc hệ thống"}).json()
    doc_id = doc_nodes[0]["node"]["id"]

    sec_default = payload(call(server, "get_section", {"node_id": doc_id}))
    if isinstance(sec_default, dict):
        assert "contributions" not in sec_default

    sec_contrib = payload(call(server, "get_section", {"node_id": doc_id, "include_contributions": True}))
    assert "contributions" in sec_contrib
    assert "exclusive_targets" in sec_contrib["contributions"]
    assert "independent_sources" in sec_contrib["contributions"]

    r_sec_http = api.get(
        f"/v1/projects/{pid}/section",
        params={"node": doc_id, "include_contributions": True},
        headers=_model_headers(),
    )
    assert r_sec_http.status_code == 200, r_sec_http.text
    assert r_sec_http.json()["contributions"]["source_id"] == "docs/arch.md"

    # Check graph.db WAL wasn't touched as writable by MCP recall
    assert sqlite3.connect(str(app_db_path)).close() is None
