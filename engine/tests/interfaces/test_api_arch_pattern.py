"""Kiểm thử API HTTP `/v1/projects/{project_id}/architecture/pattern`."""
from __future__ import annotations

import json


def _write(root, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_arch_pattern_endpoint_vi_and_en(api, copy_fixture) -> None:
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    assert api.index(pid)["state"] == "done"

    r_vi = api.get(f"/v1/projects/{pid}/architecture/pattern")
    assert r_vi.status_code == 200
    body_vi = r_vi.json()
    expected_keys = {
        "primary_id", "primary_name", "confidence", "score", "summary",
        "secondary_tags", "frameworks", "layers", "layer_flows",
        "violations_count", "evidence",
    }
    assert set(body_vi) == expected_keys
    assert body_vi["confidence"] in ("high", "medium", "low")
    assert 0.0 <= body_vi["score"] <= 1.0
    assert isinstance(body_vi["layers"], list) and len(body_vi["layers"]) >= 2
    assert set(body_vi["layers"][0]) == {"id", "label", "role", "files", "symbols", "sample_paths", "block_ids"}

    r_en = api.get(f"/v1/projects/{pid}/architecture/pattern?lang=en")
    assert r_en.status_code == 200
    body_en = r_en.json()
    assert body_en["primary_id"] == body_vi["primary_id"]
    assert body_en["summary"] != body_vi["summary"]

    bad_lang = api.get(f"/v1/projects/{pid}/architecture/pattern?lang=fr")
    assert bad_lang.status_code == 400 and bad_lang.json()["error"]["code"] == "bad_param"


def test_arch_pattern_model_audience_hides_blocked_sources(api, tmp_path) -> None:
    root = tmp_path / "model_arch"
    _write(root, "src/controllers/api_controller.py", "from src.services.api_service import ApiService\nclass ApiController:\n    def run(self): return ApiService().do()\n")
    _write(root, "src/services/api_service.py", "from src.repositories.api_repo import ApiRepository\nclass ApiService:\n    def do(self): return ApiRepository().read()\n")
    _write(root, "src/repositories/api_repo.py", "class ApiRepository:\n    def read(self): return 1\n")
    _write(root, "secrets/credentials.py", "def load_secret_key():\n    return 'top'\n")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r_model = api.get(
        f"/v1/projects/{pid}/architecture/pattern?lang=en",
        headers={"X-NexGraph-Audience": "model"},
    )
    assert r_model.status_code == 200
    text = json.dumps(r_model.json(), ensure_ascii=False)
    assert "credentials" not in text
    assert "secrets" not in text
    assert r_model.json()["primary_id"] == "layered_ntier"


def test_arch_pattern_auth_host_and_404(api, copy_fixture) -> None:
    pid = api.open(copy_fixture("bookstore_app"))["project_id"]
    assert api.index(pid)["state"] == "done"
    url = f"/v1/projects/{pid}/architecture/pattern"
    assert api.client.get(url).status_code == 401
    assert api.client.get(url, headers={**api.headers, "Host": "evil.com"}).status_code == 403
    assert api.get("/v1/projects/nope/architecture/pattern").status_code == 404
