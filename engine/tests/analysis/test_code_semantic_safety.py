"""Wave 3 security tests: Safe opt-in `code_semantic` (`cloud_skeleton` body/secret stripping & `local_full` loopback gate)."""
from __future__ import annotations

import pytest

from nexgraph_engine.analysis.semantic.chunks import Sources, plan
from nexgraph_engine.analysis.semantic.code_skeleton import extract_code_skeleton
from nexgraph_engine.analysis.semantic.transport import DirectTransport
from nexgraph_engine.analysis.semantic.url_guard import ALLOW_ENV, validate_loopback_url


def test_cloud_skeleton_strips_bodies_and_secrets_python_ts_dart():
    py_code = '''
import os
from db import Session

MASTER_KEY = "sk-live-SUPERSECRET999999"

class PaymentService:
    """Processes customer card payments safely."""

    @audit_log("secret_header_value_xyz")
    def charge(self, amount: int, api_key: str = "sk-default-SECRET123456") -> bool:
        """Charges a payment amount."""
        proprietary_margin = amount * 0.1337
        hidden_token = "ghp_ABCDEF1234567890secret"
        if hidden_token == "secret_compare_val":
            return False
        return gateway.submit(amount, proprietary_margin)
'''
    py_skel = extract_code_skeleton("src/payment.py", py_code, "python")
    assert "class PaymentService" in py_skel
    assert "def charge" in py_skel
    assert "Processes customer card payments safely." in py_skel
    assert "gateway.submit" in py_skel
    for forbidden in (
        "SUPERSECRET999999",
        "SECRET123456",
        "ghp_ABCDEF1234567890secret",
        "secret_compare_val",
        "secret_header_value_xyz",
        "proprietary_margin",
        "0.1337",
    ):
        assert forbidden not in py_skel

    ts_code = '''
import { HttpClient } from "./http";

const INTERNAL_SECRET = "sk-ts-SECRET-888888";

/** Handles user session authentication. */
export class AuthController {
  /** Validates incoming bearer token. */
  async verify(token: string = "hardcoded_ts_secret"): Promise<boolean> {
    const secretSalt = "ts_salt_private_42";
    const ok = await cryptoCheck(token, secretSalt);
    return ok && auditTrail.record(token);
  }
}
'''
    ts_skel = extract_code_skeleton("src/auth.ts", ts_code, "typescript")
    assert "class AuthController" in ts_skel
    assert "verify" in ts_skel
    assert "Handles user session authentication." in ts_skel
    assert "cryptoCheck" in ts_skel
    for forbidden in ("SECRET-888888", "hardcoded_ts_secret", "ts_salt_private_42", "secretSalt"):
        assert forbidden not in ts_skel

    dart_code = '''
import 'package:http/http.dart';

/// Manages local secure vault operations.
class VaultRepo {
  final String _pin = "dart_super_secret_pin_99";

  /// Saves encrypted record to storage.
  Future<void> save(String key) async {
    const secretMagic = "dart_body_literal_secret";
    await encryptPayload(key, secretMagic);
    storageBox.put(key);
  }
}
'''
    dart_skel = extract_code_skeleton("lib/vault.dart", dart_code, "dart")
    assert "class VaultRepo" in dart_skel
    assert "save" in dart_skel
    assert "Manages local secure vault operations." in dart_skel
    for forbidden in ("dart_super_secret_pin_99", "dart_body_literal_secret", "secretMagic"):
        assert forbidden not in dart_skel


def test_fallback_skeleton_strips_python_one_liner_bodies():
    src = (
        'def dispatch_target(): return proprietary("fallback-secret-1")\n'
        'class Hidden: token = "fallback-secret-2"\n'
        "def normal(x: int) -> bool: return check(x)\n"
    )
    skel = extract_code_skeleton("src/one.zzz", src, None)
    assert "def dispatch_target():" in skel
    assert "def normal(x: int) -> bool:" in skel
    assert "class Hidden:" in skel
    for forbidden in ("proprietary", "fallback-secret-1", "fallback-secret-2", "token ="):
        assert forbidden not in skel


@pytest.mark.parametrize("bad_url", [
    "https://api.openai.com/v1",
    "https://api.anthropic.com/v1",
    "http://192.168.1.10:11434/v1",
    "http://10.0.0.5:8080/v1",
    "http://localhost.evil.com/v1",
    "http://127.0.0.1.nip.io/v1",
    "http://0.0.0.0:11434/v1",
    "http://user:pass@127.0.0.1:11434/v1",
    "file:///etc/passwd",
    "http://127.0.0.2:11434/v1",
    "http://[::ffff:127.0.0.1]:11434/v1",
    "http://127.0.0.1:99999/v1",
    "http://127.0.0.1:abc/v1",
])
def test_local_full_hard_rejects_non_loopback_even_with_allow_env(monkeypatch, bad_url):
    monkeypatch.setenv(ALLOW_ENV, "1")  # NEXGRAPH_ALLOW_HTTP_PROVIDER must NEVER bypass local_full loopback guard
    with pytest.raises(ValueError):
        validate_loopback_url(bad_url)
    with pytest.raises(ValueError):
        DirectTransport(bad_url, "", "qwen2.5-coder", require_loopback=True)


@pytest.mark.parametrize("good_url", [
    "http://127.0.0.1:11434/v1",
    "http://localhost:11434/v1",
    "http://[::1]:11434/v1",
])
def test_local_full_accepts_strict_loopback(good_url):
    assert validate_loopback_url(good_url) == good_url
    tr = DirectTransport(good_url, "", "qwen2.5-coder", require_loopback=True)
    assert tr.require_loopback is True


def test_code_semantic_off_by_default_and_api_gates(api, tmp_path):
    root = tmp_path / "code_sec"
    root.mkdir()
    (root / "secret_svc.py").write_text(
        'def process(user_id: int) -> str:\n    """Process order."""\n    api_secret = "sk-live-NEVERLEAK999"\n    return db_save(user_id)\n',
        encoding="utf-8",
    )
    (root / ".env").write_text("DATABASE_URL=postgres://admin:topsecret@db/prod\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    # 0. Gate fires even before the AI-enabled check: no consent while AI still off -> consent error, not ai_disabled
    r_pre_ai = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "code_semantic",
            "transport": {"kind": "direct", "base_url": "http://127.0.0.1:11434/v1", "model": "qwen"},
        },
    )
    assert r_pre_ai.status_code == 403
    assert r_pre_ai.json()["error"]["code"] == "code_semantic_consent_required"

    assert api.client.put(f"/v1/projects/{pid}/ai", headers=api.headers, json={"enabled": True}).status_code == 200

    # 1. Default without consent -> 403 code_semantic_consent_required
    r_no_consent = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "code_semantic",
            "transport": {"kind": "direct", "base_url": "http://127.0.0.1:11434/v1", "model": "qwen"},
        },
    )
    assert r_no_consent.status_code == 403
    assert r_no_consent.json()["error"]["code"] == "code_semantic_consent_required"

    # 2. Consent True but mode='off' -> 403
    r_off = api.post(
        f"/v1/projects/{pid}/semantic/estimate",
        json={
            "targets": "code_semantic",
            "code_semantic_consent": True,
            "code_semantic_mode": "off",
        },
    )
    assert r_off.status_code == 403

    # 3. local_full with cloud URL -> 400 bad_url
    r_cloud_local = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "code_semantic",
            "code_semantic_consent": True,
            "code_semantic_mode": "local_full",
            "transport": {"kind": "direct", "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini"},
        },
    )
    assert r_cloud_local.status_code == 400
    assert r_cloud_local.json()["error"]["code"] == "bad_url"

    # 4. local_full with app transport -> 400 bad_url (cannot enforce loopback)
    r_app_local = api.post(
        f"/v1/projects/{pid}/semantic",
        json={
            "targets": "code_semantic",
            "code_semantic_consent": True,
            "code_semantic_mode": "local_full",
            "transport": {"kind": "app", "model_label": "cloud"},
        },
    )
    assert r_app_local.status_code == 400

    # 5. cloud_skeleton plan strips secret body & blocks .env
    services = api.app.state.services
    info = services.registry.get(pid)
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.storage.store.graph_store import GraphStore

    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        chunks = plan(
            "code_semantic",
            GraphStore(conn),
            Sources(root, None, tmp_path / "tr"),
            code_semantic_mode="cloud_skeleton",
            code_semantic_consent=True,
        )
        assert len(chunks) == 1
        assert "def process" in chunks[0].user
        assert "db_save" in chunks[0].user
        assert "NEVERLEAK999" not in chunks[0].user
        assert "topsecret" not in chunks[0].user
        assert ".env" not in chunks[0].files
    finally:
        conn.close()
