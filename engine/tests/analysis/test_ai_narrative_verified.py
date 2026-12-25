"""Wave 3 W3.6 tests: Verified opt-in AI narrative (OFF by default, SQLite citation verification, commit_sha cache)."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from nexgraph_engine.analysis.semantic.narrative import verify_citations
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore


def _start_mock_llm(responses: list[dict]):
    calls: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            calls.append(body)
            idx = min(len(calls) - 1, len(responses) - 1)
            reply = {
                "choices": [{"message": {"content": json.dumps(responses[idx], ensure_ascii=False)}}],
                "usage": {"prompt_tokens": 120, "completion_tokens": 80},
            }
            raw = json.dumps(reply).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_args):
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_port}/v1", calls


@pytest.mark.slow
def test_ai_narrative_off_by_default_verified_citations_and_commit_cache(api, copy_fixture):
    root = copy_fixture("py_mini")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    # Find one real symbol node to cite
    hits = api.get(f"/v1/projects/{pid}/search", params={"q": "app"}).json()
    real_node = next(h["node"] for h in hits if h["node"]["file"])

    # 1. OFF by default: GET cache returns empty with 0 LLM calls; POST returns 403 ai_disabled
    r_cached = api.get(f"/v1/projects/{pid}/semantic/narrative", params={"target": "overview_narrative", "lang": "vi"})
    assert r_cached.status_code == 200
    assert r_cached.json() == {"cached": False, "narrative": None}

    r_disabled = api.post(
        f"/v1/projects/{pid}/semantic/narrative",
        json={"target": "overview_narrative", "lang": "vi"},
    )
    assert r_disabled.status_code == 403
    assert r_disabled.json()["error"]["code"] == "ai_disabled"

    # 2. Enable AI opt-in & run against local mock LLM returning 2 real citations + 2 hallucinated citations
    assert api.client.put(f"/v1/projects/{pid}/ai", headers=api.headers, json={"enabled": True}).status_code == 200

    mock_payload = {
        "text": "Dự án py_mini tổ chức theo cấu trúc gọn nhẹ.",
        "sections": [
            {
                "title": "Điểm vào chính",
                "body": "Khởi chạy từ mô-đun ứng dụng.",
                "citations": [
                    {"node_id": real_node["id"], "file": real_node["file"], "line": real_node["line_start"] or 1, "label": real_node["label"]},
                    {"file": real_node["file"], "line": 1, "label": "tệp thật"},
                    {"node_id": "fake/nonexistent.py::ghost#function", "file": "fake/nonexistent.py", "line": 99, "label": "ảo giác"},
                    {"node_id": real_node["id"], "file": "wrong/path.py", "line": 1, "label": "sai tệp"},
                ],
            }
        ],
        "labels": {"dir:src": "Core Service"},
    }
    server, base_url, calls = _start_mock_llm([mock_payload])
    commit_a = "a" * 40
    commit_b = "b" * 40
    try:
        r1 = api.post(
            f"/v1/projects/{pid}/semantic/narrative",
            json={
                "target": "overview_narrative",
                "lang": "vi",
                "commit_sha": commit_a,
                "transport": {"kind": "direct", "base_url": base_url, "model": "local-test"},
            },
        )
        assert r1.status_code == 200
        b1 = r1.json()
        assert b1["cached"] is False
        assert b1["commit_sha"] == commit_a
        assert b1["labels"] == {"dir:src": "Core Service"}
        assert b1["evidence_ratio"] == {"verified": 2, "total": 4}
        verified_flags = [c["verified"] for c in b1["sections"][0]["citations"]]
        assert verified_flags == [True, True, False, False]
        assert len(calls) == 1

        # 3. Read-only GET hits cache (0 extra LLM calls!)
        r_get_hit = api.get(
            f"/v1/projects/{pid}/semantic/narrative",
            params={"target": "overview_narrative", "lang": "vi", "commit_sha": commit_a},
        )
        assert r_get_hit.status_code == 200
        assert r_get_hit.json()["cached"] is True
        assert r_get_hit.json()["narrative"]["evidence_ratio"] == {"verified": 2, "total": 4}
        assert len(calls) == 1

        # 4. Second POST at same commit_sha serves from cache (0 extra LLM calls!)
        r2 = api.post(
            f"/v1/projects/{pid}/semantic/narrative",
            json={"target": "overview_narrative", "lang": "vi", "commit_sha": commit_a},
        )
        assert r2.status_code == 200
        assert r2.json()["cached"] is True
        assert len(calls) == 1

        # 5. Different commit_sha invalidates cache and calls LLM once more (also exercise tour_narrative & arch_labels)
        r3 = api.post(
            f"/v1/projects/{pid}/semantic/narrative",
            json={
                "target": "tour_narrative",
                "lang": "en",
                "commit_sha": commit_b,
                "transport": {"kind": "direct", "base_url": base_url, "model": "local-test"},
            },
        )
        assert r3.status_code == 200
        assert r3.json()["cached"] is False
        assert len(calls) == 2

        r4 = api.post(
            f"/v1/projects/{pid}/semantic/narrative",
            json={
                "target": "arch_labels",
                "lang": "vi",
                "commit_sha": commit_b,
                "transport": {"kind": "direct", "base_url": base_url, "model": "local-test"},
            },
        )
        assert r4.status_code == 200
        assert r4.json()["labels"] == {"dir:src": "Core Service"}
        assert len(calls) == 3
    finally:
        server.shutdown()
        server.server_close()


def test_verify_citations_unit_direct(tmp_path):
    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("cit", False)
    run_id = store.begin_run(files_total=1)
    from nexgraph_engine.core.ids import file_node_id, node_id
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.models import FileRec, Node

    store.add_file(run_id, FileRec("a.py", "python", 10, 1, "a" * 64))
    nid = node_id("a.py", "fn", NodeKind.FUNCTION)
    store.add_nodes([
        Node(file_node_id("a.py"), NodeKind.FILE, "a.py", "a.py", file="a.py"),
        Node(nid, NodeKind.FUNCTION, "fn", "fn", file="a.py", line_start=3, line_end=8),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
    store.commit()

    out = verify_citations(conn, [
        {"node_id": nid},
        {"file": "a.py", "line": 4},
        {"node_id": "missing#function"},
        {},
    ])
    assert [c["verified"] for c in out] == [True, True, False, False]
    assert out[0]["line"] == 3 and out[0]["end_line"] == 8 and out[0]["file"] == "a.py"

    # Dòng bịa ngoài khoảng 3..8 (hoặc end_line vượt quá) không được tính là đã kiểm chứng.
    bad_lines = verify_citations(conn, [
        {"node_id": nid, "line": 999},
        {"node_id": nid, "line": 5, "end_line": 99},
        {"node_id": nid, "line": 5},
    ])
    assert [c["verified"] for c in bad_lines] == [False, False, True]
    conn.close()


def test_verify_citations_proves_anchor_only_not_claim_proof(tmp_path):
    """G018 Bước 02: `verify_citations` chỉ xác minh neo có thật;
    cùng dòng `order.save()` vẫn phải giữ nhận định chưa chứng minh ở `claim_supported=False, question_open=True`.
    """
    from nexgraph_engine.analysis.arch.evidence import evidence_for
    from nexgraph_engine.core.ids import file_node_id, node_id
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.storage.store.models import FileRec, Node

    (tmp_path / "orders.py").write_text(
        "def save_order(order):\n"
        "    order.save()\n",
        encoding="utf-8",
    )
    conn = open_graph_db(tmp_path / "g_cit.db")
    try:
        store = GraphStore(conn)
        store.init_project("cit_claim", False)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("orders.py", "python", 40, 1, "a" * 64))
        nid = node_id("orders.py", "save_order", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("orders.py"), NodeKind.FILE, "orders.py", "orders.py", file="orders.py"),
            Node(nid, NodeKind.FUNCTION, "save_order", "save_order", file="orders.py", line_start=1, line_end=2),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()

        cit = {"node_id": nid, "file": "orders.py", "line": 2}
        assert verify_citations(conn, [cit])[0]["verified"] is True

        ev_save = evidence_for(
            store,
            claim={"claim_id": "c-save", "text": "order.save() lưu đơn", "citations": [cit]},
            root=tmp_path,
        )
        assert ev_save["anchor_valid"] is True
        assert ev_save["claim_role"] == "supporting"
        assert ev_save["claim_supported"] is True
        assert ev_save["question_open"] is False

        ev_enroll = evidence_for(
            store,
            claim={"claim_id": "c-enroll", "text": "Đã ghi danh thành công", "citations": [cit]},
            root=tmp_path,
        )
        assert ev_enroll["anchor_valid"] is True
        assert ev_enroll["line_exists"] is True
        assert ev_enroll["claim_role"] == "unknown"
        assert ev_enroll["claim_supported"] is False
        assert ev_enroll["question_open"] is True
    finally:
        conn.close()
