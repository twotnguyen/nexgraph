"""Wave 1 (v0.3.0) semantic tests: 3 REST LLM adapters, SSRF/redirect blocking, opt-in cost.json, CH-14 file_slice."""
from __future__ import annotations

import base64
import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from nexgraph_engine.analysis.semantic import prompt
from nexgraph_engine.analysis.semantic.chunks import Chunk
from nexgraph_engine.analysis.semantic.transport import (
    ANTHROPIC_API_VERSION,
    ChunkError,
    DirectTransport,
    estimate_cost_usd,
    lookup_unit_price,
    record_cost_ledger,
)

KEY = "sk-wave1-SECRET-token-8821c0"
TERMINAL = {"done", "error", "cancelled"}


class MultiProviderServer:
    """Local stub HTTP server speaking OpenAI-compat, Anthropic Messages, Gemini REST, and 302 redirect traps."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.steal_calls: list[dict] = []
        self.redirect_all = False
        self.reply_text = json.dumps({"nodes": [], "edges": []})
        self.reply_fn = None
        srv_ref = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                body = json.loads(raw)
                record = {
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
                if self.path.startswith("/steal"):
                    srv_ref.steal_calls.append(record)
                    self.send_response(200)
                    self.end_headers()
                    return
                srv_ref.calls.append(record)
                if srv_ref.redirect_all:
                    self.send_response(302)
                    self.send_header("Location", f"{srv_ref.base_url}/steal")
                    self.end_headers()
                    return
                text = srv_ref.reply_fn(record) if srv_ref.reply_fn else srv_ref.reply_text
                if self.path.endswith("/messages"):
                    payload = {
                        "id": "msg_1",
                        "type": "message",
                        "content": [{"type": "text", "text": text}],
                        "usage": {
                            "input_tokens": 120,
                            "cache_read_input_tokens": 30,
                            "cache_creation_input_tokens": 10,
                            "output_tokens": 40,
                        },
                    }
                elif ":generateContent" in self.path:
                    payload = {
                        "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}}],
                        "usageMetadata": {"promptTokenCount": 200, "candidatesTokenCount": 50},
                    }
                else:
                    payload = {
                        "choices": [{"message": {"content": text}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 100, "completion_tokens": 25},
                    }
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, *args) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture
def multi_llm():
    srv = MultiProviderServer()
    yield srv
    srv.close()


def _sample_chunk(*, with_image: bool = False) -> Chunk:
    img = base64.standard_b64encode(b"\x89PNG\r\n\x1a\n" + b"\0" * 16).decode("ascii")
    return Chunk(
        id="c1",
        files=["docs/guide.md"],
        system="Return strict JSON.",
        user="Extract concepts.",
        images=[img] if with_image else [],
        image_types=["image/png"] if with_image else [],
        max_output_tokens=1024,
    )


def _wait_job(api, job_id: str, timeout: float = 30.0) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in TERMINAL:
            return job
        time.sleep(0.02)
    raise AssertionError(f"job did not finish: {job}")


# --- 1B: 3 REST LLM Adapters + SSRF + Redirect + cost.json -----------------------------------------
def test_openai_compat_adapter_text_and_images(multi_llm: MultiProviderServer):
    tr = DirectTransport(f"{multi_llm.base_url}/v1", KEY, "gpt-4o-mini", provider="openai_compat")
    text, in_tok, out_tok = tr.complete(_sample_chunk(with_image=True))
    assert json.loads(text) == {"nodes": [], "edges": []}
    assert (in_tok, out_tok) == (100, 25)
    call = multi_llm.calls[-1]
    assert call["path"] == "/v1/chat/completions"
    assert call["headers"]["authorization"] == f"Bearer {KEY}"
    user_content = call["body"]["messages"][1]["content"]
    assert isinstance(user_content, list) and user_content[1]["type"] == "image_url"
    assert user_content[1]["image_url"]["url"].startswith("data:image/png;base64,")
    assert KEY not in repr(tr)


def test_anthropic_adapter_headers_images_and_cache_tokens(multi_llm: MultiProviderServer):
    tr = DirectTransport(multi_llm.base_url, KEY, "claude-sonnet-4", provider="anthropic")
    text, in_tok, out_tok = tr.complete(_sample_chunk(with_image=True))
    assert json.loads(text) == {"nodes": [], "edges": []}
    # input_tokens (120) + cache_read (30) + cache_creation (10) = 160
    assert (in_tok, out_tok) == (160, 40)
    call = multi_llm.calls[-1]
    assert call["path"] == "/v1/messages"
    assert call["headers"]["x-api-key"] == KEY
    assert call["headers"]["anthropic-version"] == ANTHROPIC_API_VERSION
    assert "authorization" not in call["headers"]
    assert call["body"]["system"] == "Return strict JSON."
    user_blocks = call["body"]["messages"][0]["content"]
    assert user_blocks[0]["type"] == "image"
    assert user_blocks[0]["source"]["type"] == "base64"
    assert user_blocks[0]["source"]["media_type"] == "image/png"
    assert user_blocks[1] == {"type": "text", "text": "Extract concepts."}
    assert KEY not in repr(tr)


def test_gemini_adapter_headers_inline_data_and_no_key_in_url(multi_llm: MultiProviderServer):
    tr = DirectTransport(multi_llm.base_url, KEY, "gemini-2.5-flash", provider="gemini")
    text, in_tok, out_tok = tr.complete(_sample_chunk(with_image=True))
    assert json.loads(text) == {"nodes": [], "edges": []}
    assert (in_tok, out_tok) == (200, 50)
    call = multi_llm.calls[-1]
    assert call["path"] == "/v1beta/models/gemini-2.5-flash:generateContent"
    assert KEY not in call["path"]
    assert call["headers"]["x-goog-api-key"] == KEY
    assert call["body"]["systemInstruction"] == {"parts": [{"text": "Return strict JSON."}]}
    parts = call["body"]["contents"][0]["parts"]
    assert parts[0] == {"text": "Extract concepts."}
    assert parts[1]["inline_data"]["mime_type"] == "image/png"
    assert parts[1]["inline_data"]["data"]
    assert KEY not in repr(tr)


@pytest.mark.parametrize("provider", ["openai_compat", "anthropic", "gemini"])
def test_all_three_providers_block_redirects_and_never_forward_keys(multi_llm: MultiProviderServer, provider: str):
    multi_llm.redirect_all = True
    tr = DirectTransport(multi_llm.base_url, KEY, "gemini-2.5-flash", provider=provider)  # type: ignore[arg-type]
    with pytest.raises(ChunkError) as exc:
        tr.complete(_sample_chunk())
    assert "302" in str(exc.value)
    assert KEY not in str(exc.value)
    assert multi_llm.steal_calls == []


@pytest.mark.parametrize("provider", ["openai_compat", "anthropic", "gemini"])
@pytest.mark.parametrize("bad_url", [
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.5:8080/v1",
    "http://192.168.1.9/v1",
    "file:///etc/passwd",
])
def test_all_three_providers_block_ssrf(provider: str, bad_url: str):
    with pytest.raises(ValueError):
        DirectTransport(bad_url, KEY, "gemini-2.5-flash", provider=provider)  # type: ignore[arg-type]


def test_gemini_rejects_unsafe_model_path_traversal(multi_llm: MultiProviderServer):
    for bad in ("../evil", "a/b?key=1", "gemini 2.5", ""):
        with pytest.raises(ValueError):
            DirectTransport(multi_llm.base_url, KEY, bad, provider="gemini")


def test_unknown_provider_rejected(multi_llm: MultiProviderServer):
    with pytest.raises(ValueError, match="Provider"):
        DirectTransport(multi_llm.base_url, KEY, "m", provider="bedrock")  # type: ignore[arg-type]


def test_cost_ledger_opt_in_configurable_prices_and_safety(multi_llm: MultiProviderServer, tmp_path: Path):
    # Price lookup & custom override
    assert lookup_unit_price("claude-sonnet-4-20260514") == (3.0, 15.0)
    assert lookup_unit_price("local-ollama-qwen") == (0.0, 0.0)
    assert estimate_cost_usd("my-custom", 1_000_000, 500_000, price_table={"my-custom": (4.0, 12.0)}) == 10.0

    # Default (cost_ledger_path=None): writes no cost.json
    default_tr = DirectTransport(multi_llm.base_url, KEY, "claude-sonnet-4", provider="anthropic")
    default_tr.complete(_sample_chunk())
    assert not (tmp_path / "cost.json").exists()

    # Opt-in: writes cumulative ledger with configurable unit prices and zero key leakage
    cost_path = tmp_path / ".nexgraph" / "cost.json"
    tr = DirectTransport(
        multi_llm.base_url,
        KEY,
        "my-custom-model",
        provider="anthropic",
        cost_ledger_path=cost_path,
        price_table={"my-custom-model": {"input_per_1m": 10.0, "output_per_1m": 20.0}},
        cost_target="docs",
    )
    tr.complete(_sample_chunk())
    tr.complete(_sample_chunk())
    raw = cost_path.read_text(encoding="utf-8")
    assert KEY not in raw
    ledger = json.loads(raw)
    assert ledger["total_input_tokens"] == 320
    assert ledger["total_output_tokens"] == 80
    assert len(ledger["runs"]) == 2
    assert ledger["runs"][0]["provider"] == "anthropic"
    assert ledger["runs"][0]["target"] == "docs"
    # 320 * 10 / 1e6 + 80 * 20 / 1e6 = 0.0032 + 0.0016 = 0.0048
    assert ledger["total_estimated_cost_usd"] == pytest.approx(0.0048)

    # Corrupt cost.json is left untouched (fail-safe)
    corrupt = tmp_path / "corrupt.json"
    corrupt.write_text("{not-json", encoding="utf-8")
    assert record_cost_ledger(corrupt, provider="gemini", model="gemini-2.5-flash", input_tokens=10, output_tokens=5) is None
    assert corrupt.read_text(encoding="utf-8") == "{not-json"

    # Symlink target is refused
    target = tmp_path / "real.json"
    target.write_text("{}", encoding="utf-8")
    sym = tmp_path / "sym.json"
    try:
        os.symlink(target, sym)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks unavailable")
    assert record_cost_ledger(sym, provider="gemini", model="gemini-2.5-flash", input_tokens=10, output_tokens=5) is None
    assert target.read_text(encoding="utf-8") == "{}"


def test_semantic_route_supports_anthropic_gemini_and_opt_in_cost_json(api, copy_fixture, multi_llm: MultiProviderServer):
    root = copy_fixture("docs_app")
    pid = api.open(root)["project_id"]
    r = api.post(f"/v1/projects/{pid}/index", json={"include_docs": True})
    assert _wait_job(api, r.json()["job_id"])["state"] == "done"
    assert api.client.put(
        f"/v1/projects/{pid}/ai",
        headers=api.headers,
        json={"enabled": True, "transport": "direct", "model": "claude-sonnet-4"},
    ).status_code == 200

    def reply(rec):
        if rec["path"].endswith("/messages"):
            rel = rec["body"]["messages"][0]["content"].split('<untrusted_source path="')[1].split('"')[0]
            return json.dumps({
                "nodes": [{"id": "n1", "label": "AnthropicConcept", "file_type": "concept", "source_file": rel}],
                "edges": [],
            })
        rel = rec["body"]["contents"][0]["parts"][0]["text"].split('<untrusted_source path="')[1].split('"')[0]
        return json.dumps({
            "nodes": [{"id": "g1", "label": "GeminiConcept", "file_type": "concept", "source_file": rel}],
            "edges": [],
        })

    multi_llm.reply_fn = reply

    # Run with Anthropic + track_cost=True
    r1 = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "docs",
            "transport": {
                "kind": "direct",
                "provider": "anthropic",
                "base_url": multi_llm.base_url,
                "api_key": KEY,
                "model": "claude-sonnet-4",
                "track_cost": True,
            },
        },
    )
    assert r1.status_code == 202, r1.text
    job1 = _wait_job(api, r1.json()["job_id"])
    assert job1["state"] == "done" and job1["result"]["chunks"]["done"] >= 1

    # Run again with Gemini (no_cache=True) + track_cost=True
    r2 = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "docs",
            "no_cache": True,
            "transport": {
                "kind": "direct",
                "provider": "gemini",
                "base_url": multi_llm.base_url,
                "api_key": KEY,
                "model": "gemini-2.5-flash",
                "track_cost": True,
            },
        },
    )
    assert r2.status_code == 202, r2.text
    job2 = _wait_job(api, r2.json()["job_id"])
    assert job2["state"] == "done" and job2["result"]["chunks"]["done"] >= 1

    info = api.app.state.services.registry.get(pid)
    cost_path = info.graph_db.parent / "cost.json"
    assert cost_path.is_file()
    ledger = json.loads(cost_path.read_text(encoding="utf-8"))
    assert [run["provider"] for run in ledger["runs"]] == ["anthropic", "gemini"]
    assert ledger["total_input_tokens"] > 0 and ledger["total_estimated_cost_usd"] > 0
    assert KEY not in cost_path.read_text(encoding="utf-8")


# --- CH-14: file_slice heading/paragraph slicing & merging for long documents -----------------------
def test_file_slice_preserves_entire_long_document_at_heading_boundaries():
    sections = [f"# Section {i}\n\n" + (f"Paragraph content {i} " * 300) + "\n\n" for i in range(1, 10)]
    full_doc = "".join(sections)
    assert len(full_doc) > 45_000

    slices = prompt.slice_doc_unit("docs/big.md", full_doc, max_chars=12_000)
    assert len(slices) >= 4
    # Contiguous and lossless: concatenating slices reproduces the exact original document
    assert "".join(text for _, text, _, _ in slices) == full_doc
    assert all(len(text) <= 12_000 for _, text, _, _ in slices)
    # Subsequent slices start on heading boundaries where possible
    assert any(text.startswith("# Section ") for _, text, idx, _ in slices if idx > 1)

    # docs_user no longer truncates at 20,000 chars — both first and last sections appear
    rendered = prompt.docs_user([("docs/big.md", full_doc)], max_chars=12_000)
    assert "Section 1" in rendered and "Section 9" in rendered
    assert f"[Part 1/{len(slices)} of docs/big.md" in rendered
    assert f"[Part {len(slices)}/{len(slices)} of docs/big.md" in rendered


def test_merge_fragments_deduplicates_concepts_and_remaps_colliding_ids():
    frag1 = {
        "nodes": [
            {"id": "n0", "label": "AuthFlow", "file_type": "concept", "source_file": "docs/spec.md", "rationale": "short"},
            {"id": "n1", "label": "TokenIssuer", "file_type": "concept", "source_file": "docs/spec.md"},
        ],
        "edges": [
            {"source": "n0", "target": "n1", "relation": "uses", "confidence": "INFERRED", "confidence_score": 0.7},
        ],
    }
    frag2 = {
        "nodes": [
            # Same concept as frag1 n0 with richer rationale
            {"id": "n0", "label": "authflow", "file_type": "concept", "source_file": "docs/spec.md", "rationale": "much more detailed rationale"},
            # Different concept reusing local ID n1!
            {"id": "n1", "label": "AuditLog", "file_type": "concept", "source_file": "docs/spec.md"},
        ],
        "edges": [
            {"source": "n0", "target": "n1", "relation": "writes", "confidence": "INFERRED", "confidence_score": 0.85},
        ],
    }
    merged = prompt.merge_fragments([frag1, frag2])
    labels = [n["label"] for n in merged["nodes"]]
    assert len(merged["nodes"]) == 3
    assert set(labels) == {"AuthFlow", "TokenIssuer", "AuditLog"}
    auth_node = next(n for n in merged["nodes"] if n["label"] == "AuthFlow")
    assert auth_node["rationale"] == "much more detailed rationale"
    # Colliding ID n1 from frag2 was namespaced so both edges point to distinct targets
    by_rel = {e["relation"]: e for e in merged["edges"]}
    assert by_rel["uses"]["target"] != by_rel["writes"]["target"]
    assert by_rel["writes"]["source"] == auth_node["id"]


def test_long_document_sliced_into_multiple_chunks_and_merged_in_sqlite(api, tmp_path: Path, multi_llm: MultiProviderServer):
    root = tmp_path / "long_doc_proj"
    root.mkdir()
    (root / "app.py").write_text("def start():\n    return 1\n", encoding="utf-8")
    part_a = "# Alpha Architecture\n\n" + ("Alpha details sentence. " * 950) + "\n\n"
    part_b = "# Omega Tail Section\n\n" + ("Omega tail details sentence. " * 950) + "\n"
    (root / "ARCHITECTURE.md").write_text(part_a + part_b, encoding="utf-8")
    assert len(part_a + part_b) > 40_000

    pid = api.open(root)["project_id"]
    idx_job = _wait_job(api, api.post(f"/v1/projects/{pid}/index", json={"include_docs": True}).json()["job_id"])
    assert idx_job["state"] == "done"

    est = api.post(f"/v1/projects/{pid}/semantic/estimate", json={"targets": "docs"}).json()
    assert est["chunks"] >= 2  # single long doc was sliced into >=2 chunks!

    api.client.put(
        f"/v1/projects/{pid}/ai",
        headers=api.headers,
        json={"enabled": True, "transport": "direct", "model": "gpt-test"},
    )

    def reply(rec):
        user_text = rec["body"]["messages"][1]["content"]
        if "Alpha Architecture" in user_text:
            label = "AlphaConcept"
        elif "Omega Tail Section" in user_text:
            label = "OmegaConcept"
        else:
            label = "MiddleConcept"
        return json.dumps({
            "nodes": [{"id": "n0", "label": label, "file_type": "concept", "source_file": "ARCHITECTURE.md"}],
            "edges": [],
        })

    multi_llm.reply_fn = reply
    run_resp = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "docs",
            "transport": {
                "kind": "direct",
                "provider": "openai_compat",
                "base_url": f"{multi_llm.base_url}/v1",
                "api_key": KEY,
                "model": "gpt-test",
            },
        },
    )
    assert run_resp.status_code == 202
    job = _wait_job(api, run_resp.json()["job_id"])
    assert job["state"] == "done" and job["result"]["chunks"]["done"] >= 2

    info = api.app.state.services.registry.get(pid)
    conn = sqlite3.connect(info.graph_db)
    labels = {r[0] for r in conn.execute("SELECT nhan FROM nut WHERE loai_nut = 'concept'")}
    conn.close()
    # Both first-slice AND last-slice concepts must survive (later slices merge, never wipe earlier slices!)
    assert {"AlphaConcept", "OmegaConcept"} <= labels
