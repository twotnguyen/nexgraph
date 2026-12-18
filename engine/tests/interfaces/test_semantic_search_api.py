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
