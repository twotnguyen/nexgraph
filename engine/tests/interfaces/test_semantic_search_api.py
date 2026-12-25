"""H2 · API/MCP tìm kiếm ngữ nghĩa opt-in: trạng thái, bật/tắt, mode keyword|semantic|hybrid, mặc định giữ nguyên."""
from __future__ import annotations

import time
import zlib

import pytest

import nexgraph_engine.analysis.semantic_search.index as sem_index
import nexgraph_engine.analysis.semantic_search.search as sem_search
import nexgraph_engine.analysis.semantic_search.service as sem_service
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL
from nexgraph_engine.interfaces.mcp.server import build_server
from support import call, payload

FILES = {
    "payments.py": '\'\'\'Payment processing: charge customer and process checkout payment.\'\'\'\ndef charge(amount: int) -> None:\n    raise NotImplementedError\n',
    "auth.py": '\'\'\'Authentication and login: verify password and issue token.\'\'\'\ndef login(user: str, password: str) -> str:\n    return user\n',
    "cart.py": '\'\'\'Shopping cart management: add items to the basket.\'\'\'\ndef add_to_cart(item: str) -> None:\n    raise NotImplementedError\n',
}


class FakeEncoder:
    model_id = DEFAULT_MODEL.id
    dim = DEFAULT_MODEL.dim

    def encode(self, texts, *, query: bool = False):
        groups = (("payment", "payments", "checkout", "charge"), ("auth", "login", "password", "token"), ("cart", "basket", "shopping"))
        out = []
        for text in texts:
            low = text.lower()
            vector = [0.0] * self.dim
            for index, words in enumerate(groups):
                if any(word in low for word in words):
                    vector[index] = 1.0
            if not any(vector):
                vector[10 + (zlib.crc32(low.encode()) % (self.dim - 10))] = 1.0
            norm = sum(value * value for value in vector) ** 0.5
            out.append([value / norm for value in vector])
        return out


@pytest.fixture
def setup(api, tmp_path, monkeypatch):
    root = tmp_path / "proj"
    root.mkdir()
    for rel, text in FILES.items():
        (root / rel).write_text(text, encoding="utf-8")
    p = api.open(root)
    pid = p["project_id"]
    assert api.index(pid)["state"] == "done"
    fake = FakeEncoder()
    installed = {"installed": True, "verified": True, "id": DEFAULT_MODEL.id, "ten": DEFAULT_MODEL.ten,
                 "license": "MIT", "size_bytes": DEFAULT_MODEL.size_bytes, "dim": DEFAULT_MODEL.dim}
    for module in (sem_index, sem_search, sem_service):
        monkeypatch.setattr(module, "model_status", lambda *_a, **_k: dict(installed))
    monkeypatch.setattr(sem_search, "get_encoder", lambda *_a, **_k: fake)
    api.app.state.services.semantic._encoder_factory = lambda *_a, **_k: fake
    return api, pid, root, tmp_path / "appdata"


def _wait_done(api, pid: str, timeout: float = 10.0) -> dict:
    end = time.time() + timeout
    status: dict = {}
    while time.time() < end:
        status = api.get(f"/v1/projects/{pid}/semantic-search").json()
        if status["index"]["state"] == "done" and status["index"]["embedded"] > 0:
            return status
        time.sleep(0.05)
    raise AssertionError(f"nhúng chưa xong: {status}")


def test_status_default_disabled_and_keyword_unchanged(setup):
    api, pid, _root, _data = setup
    status = api.get(f"/v1/projects/{pid}/semantic-search").json()
    assert status["enabled"] is False and status["available"] is False
    assert status["index"]["embedded"] == 0 and status["model"]["installed"] is True
    keyword = api.get(f"/v1/projects/{pid}/search", params={"q": "charge"}).json()
    assert keyword and keyword[0]["node"]["file"] == "payments.py"
    for mode in ("semantic", "hybrid"):
        r = api.get(f"/v1/projects/{pid}/search", params={"q": "process payment", "mode": mode})
        assert r.status_code == 400 and r.json()["error"]["code"] == "semantic_disabled", r.text
    assert api.get(f"/v1/projects/{pid}/search").status_code == 400


def test_enable_embed_all_modes_and_disable(setup):
    api, pid, root, data_dir = setup
    r = api.client.put(f"/v1/projects/{pid}/semantic-search", headers=api.headers, json={"enabled": True, "weight": 1.5})
    assert r.status_code == 200, r.text
    status = _wait_done(api, pid)
    assert status["enabled"] is True and status["weight"] == 1.5 and status["available"] is True
    assert status["index"]["embedded"] == 3 and status["index"]["total"] == 3
    assert status["index"]["last_embedded"] == 3

    sem = api.get(f"/v1/projects/{pid}/search", params={"q": "process payment for order", "mode": "semantic"}).json()
    assert sem and sem[0]["node"]["file"] == "payments.py"
    hyb = api.get(f"/v1/projects/{pid}/search", params={"q": "process payment for order", "mode": "hybrid"}).json()
    assert hyb and hyb[0]["node"]["file"] == "payments.py"
    kw = api.get(f"/v1/projects/{pid}/search", params={"q": "charge", "mode": "keyword"}).json()
    assert kw and kw[0]["node"]["file"] == "payments.py"
    # Mặc định không có mode thì hành vi vẫn là keyword.
    assert api.get(f"/v1/projects/{pid}/search", params={"q": "charge"}).json() == kw

    ctx = api.post(f"/v1/projects/{pid}/context", json={"question": "process payment for order", "mode": "semantic"}).json()
    assert ctx["items"] and any("vector" in item["reasons"] for item in ctx["items"])
    exp = api.post(f"/v1/projects/{pid}/explore", json={"query": "process payment for order", "mode": "hybrid", "format": "json"}).json()
    assert exp["items"]

    # Tắt: search semantic trở lại 400; keyword vẫn nguyên.
    off = api.client.put(f"/v1/projects/{pid}/semantic-search", headers=api.headers, json={"enabled": False}).json()
    assert off["enabled"] is False and off["available"] is False
    again = api.get(f"/v1/projects/{pid}/search", params={"q": "process payment", "mode": "semantic"})
    assert again.status_code == 400 and again.json()["error"]["code"] == "semantic_disabled"
    assert api.get(f"/v1/projects/{pid}/search", params={"q": "charge"}).json() == kw
    assert (data_dir / "semantic" / f"{pid}.db").is_file()


def test_mcp_mode_parameter_and_default_keyword(setup):
    api, pid, root, data_dir = setup
    r = api.client.put(f"/v1/projects/{pid}/semantic-search", headers=api.headers, json={"enabled": True})
    assert r.status_code == 200
    _wait_done(api, pid)
    server = build_server(root, data_dir)

    default = payload(call(server, "search", {"query": "charge"}))
    assert default and default[0]["node"]["file"] == "payments.py"
    semantic = payload(call(server, "search", {"query": "process payment for order", "mode": "semantic"}))
    assert semantic and semantic[0]["node"]["file"] == "payments.py"
    found = payload(call(server, "find", {"query": "process payment for order", "mode": "semantic", "kind": "function"}))
    assert found and found[0]["node"]["file"] == "payments.py"
    ctx = payload(call(server, "get_context", {"question": "process payment for order", "mode": "hybrid"}))
    assert ctx["items"] and any("vector" in item["reasons"] for item in ctx["items"])
    exp_json = payload(call(server, "nexgraph_explore", {"query": "process payment for order", "mode": "semantic", "format": "json"}))
    assert exp_json["items"]
    # Mode mặc định của nexgraph_explore vẫn là keyword (trả được markdown bình thường).
    md = call(server, "nexgraph_explore", {"query": "charge"})
    assert md.isError is False and "payments.py" in md.content[0].text


def test_g024_health_chunks_and_cursor_pagination_api(setup):
    """D07/D09 HTTP API: health báo model unfolded/chieu/provenance, chunks soi ranh giới, query phân trang cursor và từ chối khi đổi quyền/index."""
    api, pid, root, _data_dir = setup
    r = api.client.put(f"/v1/projects/{pid}/semantic-search", headers=api.headers, json={"enabled": True})
    assert r.status_code == 200
    _wait_done(api, pid)

    status = api.get(f"/v1/projects/{pid}/semantic-search").json()
    assert status["model"]["unfolded_name"] == "Xenova/multilingual-e5-small"
    assert status["index"]["schema_version"] == 2
    assert status["index"]["index_fingerprint"]

    health = api.get(f"/v1/projects/{pid}/semantic-search/health").json()
    assert health["config"]["mo_hinh_unfolded"] == "Xenova/multilingual-e5-small"
    assert health["config"]["chieu"] == DEFAULT_MODEL.dim
    assert health["counts"]["verified"] == 3
    assert health["counts"]["unverified"] == 0
    assert health["absent_evidence_rule"] == "unverified_not_refused"

    chunks = api.get(f"/v1/projects/{pid}/semantic-search/chunks").json()
    assert chunks["total"] == 3
    assert all(item["provenance_status"] == "verified" for item in chunks["items"])
    assert all(item["line_start"] is not None and item["file_hash"] for item in chunks["items"])

    # Thay đổi encoder để tạo 3 điểm giống nhau (fake encoder) cho phân trang page_size=2.
    class TiedApiEncoder:
        model_id = DEFAULT_MODEL.id
        dim = DEFAULT_MODEL.dim
        encoder_version = "api-tied-v1"

        def encode(self, texts, *, query: bool = False):
            v = [0.0] * self.dim
            v[0] = 1.0
            return [list(v) for _ in texts]

    tied = TiedApiEncoder()
    monkeypatch = pytest.MonkeyPatch()
    try:
        monkeypatch.setattr(sem_search, "get_encoder", lambda *_a, **_k: tied)
        api.app.state.services.semantic._encoder_factory = lambda *_a, **_k: tied
        sem_search.clear_matrix_cache()
        reidx = api.client.post(f"/v1/projects/{pid}/semantic-search/index", headers=api.headers, params={"force": "true"})
        assert reidx.status_code == 200
        # Chờ nhúng lại xong với encoder_version mới
        deadline = time.time() + 10.0
        while time.time() < deadline:
            h = api.get(f"/v1/projects/{pid}/semantic-search/health").json()
            if h["config"]["encoder_version"] == "api-tied-v1" and h["index"]["state"] == "done":
                break
            time.sleep(0.05)

        p1 = api.post(
            f"/v1/projects/{pid}/semantic-search/query",
            json={"query": "payment auth cart", "mode": "semantic", "page_size": 2},
        )
        assert p1.status_code == 200, p1.text
        d1 = p1.json()
        assert len(d1["items"]) == 2
        assert d1["has_more"] is True and d1["next_cursor"]

        p2 = api.post(
            f"/v1/projects/{pid}/semantic-search/query",
            json={
                "query": "payment auth cart",
                "mode": "semantic",
                "page_size": 2,
                "cursor": d1["next_cursor"],
                "snapshot": d1["snapshot"],
            },
        )
        assert p2.status_code == 200, p2.text
        d2 = p2.json()
        assert len(d2["items"]) == 1
        assert d2["has_more"] is False and d2["next_cursor"] is None
        all_ids = [it["id"] for it in d1["items"]] + [it["id"] for it in d2["items"]]
        assert len(set(all_ids)) == 3

        # Thu hồi quyền tệp qua .gitignore với audience=model -> từ chối cursor cũ với HTTP 409 stale_cursor_policy.
        (root / ".gitignore").write_text("cart.py\n", encoding="utf-8")
        stale_res = api.client.post(
            f"/v1/projects/{pid}/semantic-search/query",
            headers={**api.headers, "X-NexGraph-Audience": "model"},
            json={"query": "payment auth cart", "mode": "semantic", "cursor": d1["next_cursor"]},
        )
        assert stale_res.status_code == 409, stale_res.text
        assert stale_res.json()["error"]["code"] == "stale_cursor_policy"

        # Audience=model cũng không được xem chunk của tệp bị loại.
        blocked_chunk = api.client.get(
            f"/v1/projects/{pid}/semantic-search/chunks",
            headers={**api.headers, "X-NexGraph-Audience": "model"},
            params={"file": "cart.py"},
        )
        assert blocked_chunk.status_code == 403
        assert blocked_chunk.json()["error"]["code"] == "protected_source"

        # Dict cursor + dict snapshot trên POST /semantic-search/query (không 422).
        (root / ".gitignore").unlink()
        p2_dict = api.post(
            f"/v1/projects/{pid}/semantic-search/query",
            json={
                "query": "payment auth cart",
                "mode": "semantic",
                "page_size": 2,
                "cursor": d1["cursor"],
                "snapshot": {
                    "revision": d1["revision"],
                    "policy_digest": d1["policy_digest"],
                    "index_fingerprint": d1["index_fingerprint"],
                },
            },
        )
        assert p2_dict.status_code == 200, p2_dict.text
        assert len(p2_dict.json()["items"]) == 1

        # Chunks hỗ trợ status + offset và trả cả chunks lẫn items.
        import nexgraph_engine.analysis.semantic_search.index as idx_mod
        vpath = idx_mod.vectors_db_path(api.app.state.services.data_dir, pid)
        from contextlib import closing
        with closing(idx_mod.open_vectors_db(vpath)) as vconn:
            nids = [str(row[0]) for row in vconn.execute("SELECT id_nut FROM nut_vec ORDER BY id_nut").fetchall()]
            vconn.execute("UPDATE nut_vec SET file_hash = NULL WHERE id_nut IN (?, ?)", (nids[0], nids[1]))
            vconn.commit()
        filtered_chunks = api.get(
            f"/v1/projects/{pid}/semantic-search/chunks",
            params={"status": "unverified", "offset": 1, "limit": 10},
        )
        assert filtered_chunks.status_code == 200, filtered_chunks.text
        fc = filtered_chunks.json()
        assert fc["total"] == 2 and fc["offset"] == 1
        assert len(fc["chunks"]) == 1 and fc["chunks"] == fc["items"]
        assert fc["chunks"][0]["node_id"] == nids[1]
        assert fc["chunks"][0]["provenance_status"] == "unverified"
    finally:
        monkeypatch.undo()


def test_keyword_explore_pagination_without_vectors_ui_snapshot_regression(api, tmp_path):
    """Regression UI thật: chế độ keyword chưa có vector DB (idx=none), UI gửi snapshot {revision:'0', index_fingerprint:null} bấm Trang sau thành công."""
    root = tmp_path / "proj_ui_kw"
    root.mkdir()
    for rel, code in (
        ("course_a.py", "def course_one() -> int:\n    return 1\n"),
        ("course_b.py", "def course_two() -> int:\n    return 2\n"),
        ("course_c.py", "def course_three() -> int:\n    return 3\n"),
    ):
        (root / rel).write_text(code, encoding="utf-8")
    p = api.open(root)
    pid = p["project_id"]
    assert api.index(pid)["state"] == "done"

    status = api.get(f"/v1/projects/{pid}/semantic-search").json()
    assert status["index"]["index_fingerprint"] is None
    assert status["index"]["revision"]
    assert status["index"]["policy_digest"]

    ui_snap = {
        "revision": "0",
        "policy": None,
        "policy_digest": None,
        "index_fingerprint": None,
    }
    page1 = api.post(
        f"/v1/projects/{pid}/explore",
        json={
            "query": "course",
            "mode": "keyword",
            "scope": "all",
            "page_size": 2,
            "snapshot": ui_snap,
            "compact_tree": False,
            "hide_utilities": False,
        },
    )
    assert page1.status_code == 200, page1.text
    d1 = page1.json()
    assert len(d1["items"]) == 2 and d1["has_more"] is True and d1["next_cursor"]

    page2 = api.post(
        f"/v1/projects/{pid}/explore",
        json={
            "query": "course",
            "mode": "keyword",
            "scope": "all",
            "page_size": 2,
            "cursor": d1["next_cursor"],
            "snapshot": ui_snap,
            "compact_tree": False,
            "hide_utilities": False,
        },
    )
    assert page2.status_code == 200, page2.text
    d2 = page2.json()
    assert len(d2["items"]) >= 1
    p1_ids = [it["id"] for it in d1["items"]]
    p2_ids = [it["id"] for it in d2["items"]]
    assert not (set(p1_ids) & set(p2_ids))

    all_ids = [*p1_ids, *p2_ids]
    cur = d2["next_cursor"]
    while cur:
        nxt = api.post(
            f"/v1/projects/{pid}/explore",
            json={
                "query": "course",
                "mode": "keyword",
                "scope": "all",
                "page_size": 2,
                "cursor": cur,
                "snapshot": ui_snap,
            },
        )
        assert nxt.status_code == 200, nxt.text
        dn = nxt.json()
        all_ids.extend(it["id"] for it in dn["items"])
        cur = dn["next_cursor"]
    assert len(all_ids) == d1["total_in_snapshot"] == len(set(all_ids))

    # Thu hồi quyền một tệp qua .gitignore rồi bấm trang 2 bằng cursor cũ -> phải bị từ chối 409 stale_cursor_policy.
    (root / ".gitignore").write_text("course_b.py\n", encoding="utf-8")
    stale = api.post(
        f"/v1/projects/{pid}/explore",
        json={
            "query": "course",
            "mode": "keyword",
            "scope": "all",
            "page_size": 2,
            "cursor": d1["cursor"],
            "snapshot": ui_snap,
        },
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["error"]["code"] == "stale_cursor_policy"
