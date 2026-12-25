import hashlib
import json
from pathlib import Path

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec


def test_list_flows_sorted_and_searchable(api, pid_flow):
    pid = pid_flow
    r = api.get(f"/v1/projects/{pid}/flows").json()
    assert r["total"] == 3 and r["truncated"] is False
    assert [f["name"] for f in r["flows"]][0] == "login"
    f = r["flows"][0]
    assert set(f) == {"id", "name", "kind", "detail", "entry", "steps", "files", "depth", "criticality", "truncated"}
    assert f["entry"]["id"] == "app.py::login#function" and f["kind"] == "route" and f["detail"] == 'app.post("/auth/login")'
    assert [x["name"] for x in api.get(f"/v1/projects/{pid}/flows", params={"q": "save_session"}).json()["flows"]] == ["login"]
    assert [x["name"] for x in api.get(f"/v1/projects/{pid}/flows", params={"q": "/BOOKS"}).json()["flows"]] == ["books"]
    assert api.get(f"/v1/projects/{pid}/flows", params={"kind": "main"}).json()["total"] == 1
    assert api.get(f"/v1/projects/{pid}/flows", params={"kind": "x"}).status_code == 400
    by_node = api.get(f"/v1/projects/{pid}/flows", params={"node": "repo.py::all_books#function"}).json()
    assert {x["name"] for x in by_node["flows"]} == {"books", "main"}
    page = api.get(f"/v1/projects/{pid}/flows", params={"limit": 1, "offset": 1}).json()
    assert len(page["flows"]) == 1 and page["total"] == 3 and page["truncated"] is True


def test_list_flows_combines_search_with_kind_and_node(api, pid_flow):
    """Tổ hợp q+kind/q+node: placeholder của WHERE, ORDER BY, LIMIT phải bind đúng thứ tự."""
    pid = pid_flow
    by_kind = api.get(f"/v1/projects/{pid}/flows", params={"q": "login", "kind": "route"}).json()
    assert by_kind["total"] == 1 and [f["name"] for f in by_kind["flows"]] == ["login"]

    by_node = api.get(f"/v1/projects/{pid}/flows", params={
        "q": "save_session", "node": "repo.py::save_session#function"}).json()
    assert by_node["total"] == 1 and [f["name"] for f in by_node["flows"]] == ["login"]

    no_match = api.get(f"/v1/projects/{pid}/flows", params={"q": "login", "kind": "main"}).json()
    assert no_match["total"] == 0 and no_match["flows"] == []


def test_flow_detail_has_caller_and_line(api, pid_flow):
    pid = pid_flow
    fid = api.get(f"/v1/projects/{pid}/flows", params={"q": "login"}).json()["flows"][0]["id"]
    d = api.get(f"/v1/projects/{pid}/flows/{fid}").json()
    assert [s["order"] for s in d["steps"]] == [0, 1, 2, 3, 4, 5]
    assert d["steps"][0]["caller"] is None and d["steps"][0]["depth"] == 0
    s1 = d["steps"][1]
    assert (s1["node"]["id"], s1["caller"], s1["line"], s1["depth"]) == (
        "service.py::login_user#function", "app.py::login#function", 9, 1)
    assert api.get(f"/v1/projects/{pid}/flows/999999").json()["error"]["code"] == "unknown_flow"


def test_flows_require_finished_index(api, tmp_path):
    p = api.open(tmp_path)
    assert api.get(f"/v1/projects/{p['project_id']}/flows").status_code in (404, 409)


def test_api_flow_detail_call_sites_and_revision_mismatch(api, tmp_path: Path):
    root = tmp_path / "flow_rev"
    root.mkdir()
    (root / "app.py").write_text(
        "def save():\n"
        "    return 1\n\n"
        "def run():\n"
        "    save()\n"
        "    save()\n",
        encoding="utf-8",
    )
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    fid = api.get(f"/v1/projects/{pid}/flows", params={"q": "run"}).json()["flows"][0]["id"]
    detail = api.get(f"/v1/projects/{pid}/flows/{fid}").json()
    save_step = next(s for s in detail["steps"] if s["node"]["id"] == "app.py::save#function")
    assert "revision_mismatch" not in save_step
    assert [(c["order"], c["line"], c["col"], c["target_name"]) for c in save_step["call_sites"]] == [
        (0, 5, 5, "save"),
        (1, 6, 5, "save"),
    ]

    # Modify caller file on disk after indexing -> revision_mismatch=True and omit stale call_sites
    (root / "app.py").write_text("# modified\n" + (root / "app.py").read_text(encoding="utf-8"), encoding="utf-8")
    stale = api.get(f"/v1/projects/{pid}/flows/{fid}").json()
    stale_step = next(s for s in stale["steps"] if s["node"]["id"] == "app.py::save#function")
    assert stale_step["revision_mismatch"] is True
    assert "call_sites" not in stale_step


def test_api_tests_for_graph_text_search_and_source_policy(api, tmp_path: Path):
    root = tmp_path / "tests_for_proj"
    (root / "src" / "orders").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)

    (root / "src" / "orders" / "orders.service.ts").write_text(
        "export class OrdersService {\n"
        "  confirmPayment(id: string) {\n"
        "    return { id, status: 'paid' };\n"
        "  }\n"
        "  orphanHelper() {\n"
        "    return 42;\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "src" / "orders" / "orders.service.spec.ts").write_text(
        "describe('OrdersService', () => {\n"
        "  it('handles confirmPayment idempotently', () => {\n"
        "    const ok = 'confirmPayment';\n"
        "    return ok;\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )
    (root / "src" / "orders" / "billing.py").write_text(
        "def charge_card():\n"
        "    return True\n",
        encoding="utf-8",
    )
    (root / "src" / "orders" / "test_billing.py").write_text(
        "from src.orders.billing import charge_card\n\n"
        "def test_charge_card():\n"
        "    assert charge_card()\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.spec.ts").write_text(
        "it('secret confirmPayment', () => { return 'confirmPayment'; });\n",
        encoding="utf-8",
    )
    (root / "secret" / "vault.ts").write_text(
        "export function readVault() { return 1; }\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    # Ensure charge_card has an explicit TESTED_BY edge (graph source)
    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        charge_id = node_id("src/orders/billing.py", "charge_card", NodeKind.FUNCTION)
        test_id = node_id("src/orders/test_billing.py", "test_charge_card", NodeKind.TEST)
        secret_spec_test = node_id("secret/hidden.spec.ts", "hidden_spec_test", NodeKind.TEST)
        if store.get_node(test_id) is None:
            from nexgraph_engine.storage.store.models import Node
            store.add_nodes([
                Node(
                    test_id,
                    NodeKind.TEST,
                    "test_charge_card",
                    "test_charge_card",
                    file="src/orders/test_billing.py",
                    line_start=3,
                    line_end=4,
                    is_test=True,
                ),
            ])
        store.insert_edges([Edge(charge_id, test_id, EdgeType.TESTED_BY, subtype="direct")])
        if store.get_node(secret_spec_test) is None:
            from nexgraph_engine.storage.store.models import Node
            store.add_nodes([
                Node(
                    secret_spec_test,
                    NodeKind.TEST,
                    "hidden_spec_test",
                    "hidden_spec_test",
                    file="secret/hidden.spec.ts",
                    line_start=1,
                    line_end=1,
                    is_test=True,
                ),
            ])
        store.insert_edges([Edge(charge_id, secret_spec_test, EdgeType.TESTED_BY, subtype="direct")])
        store.commit()
    finally:
        conn.close()

    # 1. Graph TESTED_BY hit
    r_graph = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": charge_id})
    assert r_graph.status_code == 200
    g_body = r_graph.json()
    assert g_body["node_id"] == charge_id
    assert g_body["source"] == "graph"
    assert any(t["id"] == test_id for t in g_body["tests"])
    assert all("passed" not in t for t in g_body["tests"])

    # 2. Fallback text_search when TESTED_BY is empty (confirmPayment in orders.service.spec.ts)
    confirm_id = node_id("src/orders/orders.service.ts", "OrdersService.confirmPayment", NodeKind.METHOD)
    r_text = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": confirm_id})
    assert r_text.status_code == 200
    t_body = r_text.json()
    assert t_body["source"] == "text_search"
    assert any(t["file"] == "src/orders/orders.service.spec.ts" and t["line_start"] == 2 for t in t_body["tests"])
    assert all("passed" not in t for t in t_body["tests"])

    # 3. No matches -> source="none"
    orphan_id = node_id("src/orders/orders.service.ts", "OrdersService.orphanHelper", NodeKind.METHOD)
    r_none = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": orphan_id})
    assert r_none.status_code == 200
    assert r_none.json() == {"node_id": orphan_id, "tests": [], "source": "none"}

    # 4. Unknown node -> 404
    r_404 = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": "missing.ts::nope#method"})
    assert r_404.status_code == 404
    assert r_404.json()["error"]["code"] == "unknown_node"

    # 5. SourcePolicy filtering under X-NexGraph-Audience: model
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    hdr = {MODEL_AUDIENCE_HEADER: "model"}

    # Excluded target node -> 403
    vault_id = node_id("secret/vault.ts", "readVault", NodeKind.FUNCTION)
    r_blocked = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": vault_id}, headers=hdr)
    assert r_blocked.status_code == 403
    assert r_blocked.json()["error"]["code"] == "protected_source"

    # Excluded spec/test file filtered out of both graph and text_search results
    g_model = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": charge_id}, headers=hdr).json()
    assert g_model["source"] == "graph"
    assert all(not t["file"].startswith("secret/") for t in g_model["tests"])

    t_model = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": confirm_id}, headers=hdr).json()
    assert t_model["source"] == "text_search"
    assert all(not t["file"].startswith("secret/") for t in t_model["tests"])


def test_api_tests_for_redacts_secrets_and_populates_match_line(api, tmp_path: Path):
    root = tmp_path / "tests_for_sec_match"
    (root / "src").mkdir(parents=True)
    (root / "specs").mkdir(parents=True)

    (root / "src" / "payment.ts").write_text(
        "export class PaymentService {\n"
        "  confirmPayment(id: string) { return id; }\n"
        "  refundOrder(id: string) { return id; }\n"
        "}\n",
        encoding="utf-8",
    )
    (root / "specs" / "payment.spec.ts").write_text(
        "import { PaymentService } from '../src/payment';\n"
        "describe('PaymentService', () => {\n"
        "  const svc = new PaymentService();\n"
        "  it('handles confirmPayment idempotently', () => {\n"
        "    return svc.confirmPayment('o1');\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )
    fake_ghp = "ghp_" + "1234567890abcdefghij1234567890abcdef"
    fake_sk = "sk-" + "test1234567890abcdefghij1234567890"
    spec_yaml = (
        f"name: refundOrder token={fake_ghp} key={fake_sk}\n"
        f"openai_key: {fake_sk} # refundOrder\n"
    )
    spec_yaml_path = root / "specs" / "refund.spec.yaml"
    spec_yaml_path.write_text(spec_yaml, encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    confirm_id = node_id("src/payment.ts", "PaymentService.confirmPayment", NodeKind.METHOD)
    refund_id = node_id("src/payment.ts", "PaymentService.refundOrder", NodeKind.METHOD)
    spec_file_id = file_node_id("specs/payment.spec.ts")

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        store = GraphStore(conn)
        # Attach a file-level TESTED_BY edge for confirmPayment so match_line is populated without mutating line_start.
        store.insert_edges([Edge(confirm_id, spec_file_id, EdgeType.TESTED_BY, subtype="import")])
        # Index specs/refund.spec.yaml into tep so text_search scans it under SourcePolicy.
        yaml_bytes = spec_yaml.encode("utf-8")
        run_id = int(conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()[0])
        store.add_file(
            run_id,
            FileRec("specs/refund.spec.yaml", "yaml", len(yaml_bytes), 1, hashlib.sha256(yaml_bytes).hexdigest(), True),
        )
        store.commit()
    finally:
        conn.close()

    # 1. File-level test node gets match_line pointing to `it('handles confirmPayment...')` (line 4), line_start preserved.
    r_graph = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": confirm_id})
    assert r_graph.status_code == 200
    g_body = r_graph.json()
    assert g_body["source"] == "graph"
    file_hit = next(t for t in g_body["tests"] if t["id"] == spec_file_id)
    assert file_hit["line_start"] is None
    assert file_hit["match_line"] == 4

    # 2. text_search on YAML spec under X-NexGraph-Audience: model redacts secrets (ghp_ / sk-) before matching/returning.
    hdr = {MODEL_AUDIENCE_HEADER: "model"}
    r_model = api.get(f"/v1/projects/{pid}/tests-for", params={"node_id": refund_id}, headers=hdr)
    assert r_model.status_code == 200
    m_body = r_model.json()
    assert m_body["source"] == "text_search"
    assert any(t["file"] == "specs/refund.spec.yaml" for t in m_body["tests"])
    dumped = json.dumps(m_body, ensure_ascii=False)
    assert fake_ghp not in dumped
    assert fake_sk not in dumped


def test_api_post_impact_with_anchor_diff_scope_and_source_policy(api, tmp_path: Path):
    """G016 + M2.2-int: POST /impact hỗ trợ anchor/diff_scope, trả 400/404 đúng chuẩn và lọc SourcePolicy."""
    root = tmp_path / "post_impact_proj"
    (root / "src").mkdir(parents=True)
    (root / "secret").mkdir(parents=True)
    (root / "tests").mkdir(parents=True)

    (root / "src" / "svc.py").write_text(
        "def confirm_order(order_id):\n"
        "    return order_id\n",
        encoding="utf-8",
    )
    (root / "src" / "handler.py").write_text(
        "from src.svc import confirm_order\n\n"
        "def handle():\n"
        "    return confirm_order('o1')\n",
        encoding="utf-8",
    )
    (root / "secret" / "hidden.py").write_text(
        "from src.svc import confirm_order\n\n"
        "def secret_caller():\n"
        "    return confirm_order('o2')\n",
        encoding="utf-8",
    )
    (root / "tests" / "test_handler.py").write_text(
        "from src.handler import handle\n\n"
        "def test_handle():\n"
        "    assert handle() == 'o1'\n",
        encoding="utf-8",
    )

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")

    confirm_id = node_id("src/svc.py", "confirm_order", NodeKind.FUNCTION)
    secret_id = node_id("secret/hidden.py", "secret_caller", NodeKind.FUNCTION)

    # 1. POST /impact với anchor dict + diff_scope
    res = api.post(
        f"/v1/projects/{pid}/impact",
        json={
            "node": confirm_id,
            "anchor": {"file": "src/svc.py", "line": 1, "side": "right"},
            "diff_scope": {"side": "right"},
            "incompatible_calls": True,
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["node"]["id"] == confirm_id
    assert body["cursor"]["file"] == "src/svc.py"
    assert "incompatible_calls" in body
    assert any(i["node"]["id"] == secret_id for i in body["impacted"])

    # 2. POST /impact với X-NexGraph-Audience: model lọc SourcePolicy + covered_node_ids
    res_model = api.post(
        f"/v1/projects/{pid}/impact",
        json={"anchor": {"file": "src/svc.py", "line": 1}},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert res_model.status_code == 200, res_model.text
    m_body = res_model.json()
    assert all(i["node"]["id"] != secret_id for i in m_body["impacted"])
    assert secret_id not in m_body["coverage"]["scope_traversed"]["covered_node_ids"]
    assert "secret/hidden.py" not in json.dumps(m_body)

    # 3. Anchor nằm trong tệp bị loại -> 403 protected_source
    blocked = api.post(
        f"/v1/projects/{pid}/impact",
        json={"anchor": {"file": "secret/hidden.py", "line": 3}},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "protected_source"

    # 4. Thiếu node & anchor -> 400; node lạ -> 404
    assert api.post(f"/v1/projects/{pid}/impact", json={}).status_code == 400
    assert api.post(f"/v1/projects/{pid}/impact", json={"node": "src/svc.py::missing#function"}).status_code == 404
