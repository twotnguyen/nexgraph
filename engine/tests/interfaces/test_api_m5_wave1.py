"""Kiểm thử tích hợp M5.1a Wave 1: HTTP /v1 ↔ MCP parity, SourcePolicy, bảo mật cho G040, G042–G043, G045–G048, G051."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload

MODEL_HEADERS = {"X-NexGraph-Audience": "model"}


def _build_wave1_project(root: Path) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "styles").mkdir(parents=True, exist_ok=True)
    (root / "data").mkdir(parents=True, exist_ok=True)
    (root / "traces").mkdir(parents=True, exist_ok=True)
    (root / "secret").mkdir(parents=True, exist_ok=True)

    (root / "package.json").write_text(
        json.dumps(
            {
                "name": "wave1-demo",
                "version": "1.0.0",
                "dependencies": {"express": "^4.18.0"},
            }
        ),
        encoding="utf-8",
    )
    (root / "src" / "server.ts").write_text(
        "import express from 'express';\n"
        "const app = express();\n"
        "export function listOrders(req: any, res: any) { return res.json([]); }\n"
        "app.get('/orders', listOrders);\n",
        encoding="utf-8",
    )
    (root / "src" / "OrdersPage.tsx").write_text(
        "export function OrdersPage() {\n"
        "  fetch('/orders');\n"
        "  return <div className='p-4'>Orders</div>;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "styles" / "theme.css").write_text(
        ":root {\n"
        "  --color-primary: #2563eb;\n"
        "  --space-sm: 8px;\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.css").write_text(
        ":root { --secret-token-color: #ff0000; }\n",
        encoding="utf-8",
    )
    (root / "data" / "metrics.csv").write_text(
        "id,service,latency_ms\n"
        "1,orders,12\n"
        "2,billing,34\n"
        "3,auth,8\n",
        encoding="utf-8",
    )
    (root / "secret" / "private.csv").write_text("secret\nx\n", encoding="utf-8")

    # SQLite ngoài hợp lệ + SQLite có trigger nguy hiểm
    ext_db = root / "data" / "outside.sqlite"
    with sqlite3.connect(ext_db) as conn:
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
        conn.execute("INSERT INTO items (id, name) VALUES (1, 'alpha'), (2, 'beta')")
        conn.commit()

    har_payload = {
        "log": {
            "version": "1.2",
            "entries": [
                {
                    "request": {
                        "method": "GET",
                        "url": "https://api.example.com/orders?token=supersecret",
                        "headers": [{"name": "Authorization", "value": "Bearer xyz"}],
                    },
                    "response": {"status": 200},
                },
                {
                    "request": {
                        "method": "POST",
                        "url": "https://api.example.com/unmapped-endpoint",
                    },
                    "response": {"status": 201},
                },
            ],
        }
    }
    (root / "traces" / "sample.har").write_text(json.dumps(har_payload), encoding="utf-8")


def test_wave1_http_mcp_parity_and_security(api, tmp_path):
    root = tmp_path / "wave1_proj"
    _build_wave1_project(root)

    proj = api.open(root)
    pid = proj["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    data_dir = Path(api.client.app.state.services.data_dir)
    server = build_server(root, data_dir)

    # 1. G040 eval_summary: fallback not_run -> HTTP /stats?sections=eval <-> MCP graph_stats(sections=['eval'])
    http_eval = api.get(f"/v1/projects/{pid}/stats", params={"sections": "eval"}, headers=MODEL_HEADERS)
    assert http_eval.status_code == 200, http_eval.text
    mcp_eval = payload(call(server, "graph_stats", {"sections": ["eval"]}))
    assert http_eval.json()["eval"]["status"] == "not_run"
    assert http_eval.json()["eval"] == mcp_eval["eval"]

    # Có eval/latest_eval_summary.json hợp lệ -> đọc & lọc SourcePolicy
    eval_dir = data_dir / "eval"
    eval_dir.mkdir(parents=True, exist_ok=True)
    summary_doc = {
        "version": "m5.v1",
        "revision": "rev-1",
        "created_at": 1700000000,
        "k_values": [5],
        "splits": [
            {
                "split": "holdout",
                "method": "explore",
                "recall_at_k": {"5": 0.8},
                "ndcg_at_k": {"5": 0.7},
                "mrr": 0.75,
                "denominators": {
                    "total_queries": 1,
                    "labeled_queries": 1,
                    "paired_queries": 1,
                    "excluded_missing_label": 0,
                    "error_queries": 0,
                    "timeout_queries": 0,
                },
            }
        ],
        "comparisons": [
            {
                "baseline": "explore",
                "candidate": "explore_tuned",
                "split": "holdout",
                "regressed_queries": [
                    {
                        "query_id": "q1",
                        "question": "q",
                        "split": "holdout",
                        "status": "improved",
                        "top_hit_ids": ["secret/hidden.css::tok", "src/server.ts::listOrders#function"],
                    }
                ],
            }
        ],
        "tuning_approved": True,
    }
    (eval_dir / "latest_eval_summary.json").write_text(json.dumps(summary_doc), encoding="utf-8")
    http_eval2 = api.get(f"/v1/projects/{pid}/stats", params={"sections": "eval"}, headers=MODEL_HEADERS)
    mcp_eval2 = payload(call(server, "graph_stats", {"sections": ["eval"]}))
    assert http_eval2.status_code == 200
    assert http_eval2.json()["eval"] == mcp_eval2["eval"]
    assert "secret/hidden.css" not in json.dumps(http_eval2.json()["eval"])

    # 2. G043 observed_diff + import/list/delete + chặn X-NexGraph-Audience: model
    # opt_in=False bị từ chối 400; model audience bị chặn 403
    no_optin = api.post(
        f"/v1/projects/{pid}/api/observed-traces/import",
        json={"file_path": "traces/sample.har", "run_id": "run-har-1", "opt_in": False},
    )
    assert no_optin.status_code == 400 and no_optin.json()["error"]["code"] == "opt_in_required"

    model_imp = api.post(
        f"/v1/projects/{pid}/api/observed-traces/import",
        json={"file_path": "traces/sample.har", "run_id": "run-har-1", "opt_in": True},
        headers=MODEL_HEADERS,
    )
    assert model_imp.status_code == 403 and model_imp.json()["error"]["code"] == "protected_source"

    ok_imp = api.post(
        f"/v1/projects/{pid}/api/observed-traces/import",
        json={"file_path": "traces/sample.har", "run_id": "run-har-1", "opt_in": True},
    )
    assert ok_imp.status_code == 200, ok_imp.text
    assert ok_imp.json()["run"]["format"] == "har"

    runs_resp = api.get(f"/v1/projects/{pid}/api/observed-traces/runs", headers=MODEL_HEADERS)
    assert runs_resp.status_code == 200
    assert [r["run_id"] for r in runs_resp.json()["runs"]] == ["run-har-1"]

    http_diff = api.get(
        f"/v1/projects/{pid}/api/routes",
        params={"view": "observed_diff", "run_id": "run-har-1"},
        headers=MODEL_HEADERS,
    )
    assert http_diff.status_code == 200, http_diff.text
    mcp_diff = payload(call(server, "list_routes", {"view": "observed_diff", "run_id": "run-har-1"}))
    assert http_diff.json()["observed_diff"] == mcp_diff["observed_diff"]
    assert mcp_diff["observed_diff"]["sanitized_secrets_dropped"] is True
    assert "supersecret" not in json.dumps(mcp_diff["observed_diff"])

    # Default list_routes không thêm observed_diff
    def_routes = payload(call(server, "list_routes", {}))
    assert "observed_diff" not in def_routes

    model_del = api.client.delete(
        f"/v1/projects/{pid}/api/observed-traces/runs/run-har-1",
        headers={**api.headers, **MODEL_HEADERS},
    )
    assert model_del.status_code == 403 and model_del.json()["error"]["code"] == "protected_source"
    ok_del = api.delete(f"/v1/projects/{pid}/api/observed-traces/runs/run-har-1")
    assert ok_del.status_code == 200 and ok_del.json()["deleted"] is True

    # 3. G045 Atlas: GET /architecture?view=atlas <-> MCP get_architecture(view='atlas')
    http_atlas = api.get(
        f"/v1/projects/{pid}/architecture",
        params={"view": "atlas", "mode": "2d"},
        headers=MODEL_HEADERS,
    )
    assert http_atlas.status_code == 200, http_atlas.text
    mcp_atlas = payload(call(server, "get_architecture", {"view": "atlas", "mode": "2d"}))
    assert http_atlas.json()["view"] == "atlas"
    assert http_atlas.json()["nodes"] == mcp_atlas["nodes"]
    assert http_atlas.json()["edges"] == mcp_atlas["edges"]
    assert "secret/" not in json.dumps(mcp_atlas)
    # Chặn selected_id trỏ tới tệp bị loại
    assert api.get(
        f"/v1/projects/{pid}/architecture",
        params={"view": "atlas", "selected_id": "file:secret/hidden.css"},
        headers=MODEL_HEADERS,
    ).status_code == 403

    # 4. G046 Design Tokens: GET /screens?sections=design_tokens <-> MCP list_screens(sections=['design_tokens'])
    http_screens = api.get(f"/v1/projects/{pid}/screens", params={"sections": "design_tokens"}, headers=MODEL_HEADERS)
    assert http_screens.status_code == 200, http_screens.text
    mcp_screens = payload(call(server, "list_screens", {"sections": ["design_tokens"]}))
    assert http_screens.json()["design_tokens"] == mcp_screens["design_tokens"]
    token_names = {t["name"] for t in mcp_screens["design_tokens"]["tokens"]}
    assert "--color-primary" in token_names
    assert "--secret-token-color" not in token_names

    # 5. G047 Release Manifest: GET /stack?sections=release_manifest <-> MCP tech_stack(sections=['release_manifest'])
    http_stack = api.get(f"/v1/projects/{pid}/stack", params={"sections": "release_manifest"}, headers=MODEL_HEADERS)
    assert http_stack.status_code == 200, http_stack.text
    mcp_stack = payload(call(server, "tech_stack", {"sections": ["release_manifest"]}))
    assert http_stack.json()["release_manifest"] == mcp_stack["release_manifest"]
    assert mcp_stack["release_manifest"]["redacted_sources_content"] is True

    # 6. G048 Tabular: POST /files/tabular <-> MCP inspect_tabular_file
    http_csv = api.post(
        f"/v1/projects/{pid}/files/tabular",
        json={"path": "data/metrics.csv", "limit": 2, "sort_by": "latency_ms", "sort_dir": "asc"},
        headers=MODEL_HEADERS,
    )
    assert http_csv.status_code == 200, http_csv.text
    mcp_csv = payload(
        call(
            server,
            "inspect_tabular_file",
            {"path": "data/metrics.csv", "limit": 2, "sort_by": "latency_ms", "sort_dir": "asc"},
        )
    )
    assert http_csv.json() == mcp_csv
    # CSV sắp xếp theo thứ tự từ điển ("12" < "34" < "8")
    assert len(mcp_csv["rows"]) == 2 and mcp_csv["rows"][0]["cells"]["service"] == "orders"

    http_sql = api.post(
        f"/v1/projects/{pid}/files/tabular",
        json={"path": "data/outside.sqlite", "table": "items"},
        headers=MODEL_HEADERS,
    )
    assert http_sql.status_code == 200, http_sql.text
    mcp_sql = payload(call(server, "inspect_tabular_file", {"path": "data/outside.sqlite", "table": "items"}))
    assert http_sql.json() == mcp_sql
    assert len(mcp_sql["rows"]) == 2

    # SourcePolicy chặn secret/private.csv ở cả HTTP và MCP
    assert api.post(
        f"/v1/projects/{pid}/files/tabular",
        json={"path": "secret/private.csv"},
    ).status_code == 403
    assert call(server, "inspect_tabular_file", {"path": "secret/private.csv"}).isError is True

    # 7. G051 Voice router được mount trong create_app()
    v_status = api.get("/v1/voice/status")
    assert v_status.status_code == 200
    assert v_status.json()["local_only"] is True
    assert api.get("/v1/voice/status", headers=MODEL_HEADERS).status_code == 403
