"""Kiểm thử bảo mật & trích xuất Hạ tầng / Cấu hình (`analysis/infra/scanner.py`)."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path

from nexgraph_engine.analysis.infra.scanner import build_infra_config


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_infra_scanner_never_reads_env_or_leaks_secret_values(tmp_path: Path, index_project) -> None:
    root = tmp_path / "infra_app"
    # Real secret files that MUST NEVER be read or leaked
    _write(root, ".env", "SUPER_SECRET_KEY=top_secret_12345\nANOTHER_ONLY_ENV=never_see_me\n")
    _write(root, ".env.local", "LOCAL_SECRET=local_secret_999\n")
    _write(root, ".env.production", "PROD_SECRET=prod_secret_888\n")

    # Allowed example template
    _write(
        root,
        ".env.example",
        "# Example env\nAPP_PORT=example_port_placeholder\nDATABASE_URL=postgres://user:pass@localhost/db\n",
    )

    _write(
        root,
        "Dockerfile",
        (
            "FROM node:20-alpine AS builder\n"
            "WORKDIR /app\n"
            "ENV DOCKER_SECRET=docker_secret_val\n"
            "ARG BUILD_TOKEN=arg_secret_val\n"
            "EXPOSE 3000 9229\n"
            'CMD ["node", "dist/main.js"]\n'
        ),
    )

    _write(
        root,
        "docker-compose.yml",
        (
            "services:\n"
            "  api:\n"
            "    build: .\n"
            "    image: my-api:latest\n"
            "    ports:\n"
            "      - '3000:3000'\n"
            "    depends_on:\n"
            "      - db\n"
            "    environment:\n"
            "      DB_PASS: secret_compose_pw\n"
            "      APP_PORT: '3000'\n"
            "  db:\n"
            "    image: postgres:16\n"
            "    ports:\n"
            "      - '5432:5432'\n"
            "    environment:\n"
            "      - POSTGRES_PASSWORD=pg_secret_pw\n"
        ),
    )

    _write(
        root,
        "k8s/deployment.yaml",
        (
            "apiVersion: apps/v1\n"
            "kind: Deployment\n"
            "metadata:\n"
            "  name: web-api\n"
            "spec:\n"
            "  template:\n"
            "    spec:\n"
            "      containers:\n"
            "        - name: api\n"
            "          image: ghcr.io/acme/api:1.0\n"
            "          ports:\n"
            "            - containerPort: 8080\n"
            "          env:\n"
            "            - name: K8S_API_SECRET\n"
            "              value: k8s_secret_val\n"
            "---\n"
            "apiVersion: v1\n"
            "kind: Secret\n"
            "metadata:\n"
            "  name: api-secrets\n"
            "stringData:\n"
            "  SECRET_FILE_KEY: k8s_secret_resource_val\n"
        ),
    )

    _write(
        root,
        ".github/workflows/ci.yml",
        (
            "name: CI\n"
            "on: [push, pull_request]\n"
            "env:\n"
            "  API_TOKEN: gh_secret_xyz\n"
            "jobs:\n"
            "  test:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: Checkout\n"
            "        uses: actions/checkout@v4\n"
            "      - name: Run tests\n"
            "        run: pnpm test\n"
            "        env:\n"
            "          STEP_TOKEN: step_secret_abc\n"
            "  build:\n"
            "    needs: test\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: Build\n"
            "        run: pnpm build\n"
        ),
    )

    _write(
        root,
        ".gitlab-ci.yml",
        (
            "stages:\n"
            "  - test\n"
            "variables:\n"
            "  GITLAB_TOKEN: gitlab_secret_val\n"
            "unit_test:\n"
            "  stage: test\n"
            "  image: python:3.12\n"
            "  script:\n"
            "    - pytest\n"
        ),
    )

    _write(
        root,
        "src/config.ts",
        (
            "export const port = process.env.APP_PORT || '3000';\n"
            "export const missing = process.env.MISSING_API_KEY;\n"
        ),
    )
    _write(
        root,
        "src/worker.py",
        (
            "import os\n"
            "def get_db():\n"
            "    return os.environ.get('DATABASE_URL')\n"
        ),
    )

    store, _, _ = index_project(root)
    result = build_infra_config(store, root)
    serialized = json.dumps(result)

    # ABSOLUTE SECURITY: none of the secret values or .env-only keys may ever appear
    forbidden_strings = (
        "top_secret_12345",
        "never_see_me",
        "ANOTHER_ONLY_ENV",
        "SUPER_SECRET_KEY",
        "local_secret_999",
        "prod_secret_888",
        "example_port_placeholder",
        "docker_secret_val",
        "arg_secret_val",
        "secret_compose_pw",
        "pg_secret_pw",
        "k8s_secret_val",
        "k8s_secret_resource_val",
        "gh_secret_xyz",
        "step_secret_abc",
        "gitlab_secret_val",
    )
    for secret in forbidden_strings:
        assert secret not in serialized, f"Leaked forbidden string: {secret}"

    # Verify containers extracted cleanly
    containers = result["containers"]
    dockerfiles = [c for c in containers if c["kind"] == "dockerfile"]
    compose_svcs = [c for c in containers if c["kind"] == "compose_service"]
    k8s_res = [c for c in containers if c["kind"] == "k8s_resource"]
    assert len(dockerfiles) == 1
    assert "node:20-alpine" in dockerfiles[0]["images"]
    assert "3000" in dockerfiles[0]["ports"]
    assert "DOCKER_SECRET" in dockerfiles[0]["env_keys"]
    assert "BUILD_TOKEN" in dockerfiles[0]["env_keys"]

    api_svc = next(c for c in compose_svcs if c["name"] == "api")
    assert "db" in api_svc["depends_on"]
    assert "DB_PASS" in api_svc["env_keys"]
    db_svc = next(c for c in compose_svcs if c["name"] == "db")
    assert "POSTGRES_PASSWORD" in db_svc["env_keys"]

    assert len(k8s_res) == 1
    assert k8s_res[0]["name"] == "web-api"
    assert "K8S_API_SECRET" in k8s_res[0]["env_keys"]

    # Verify CI pipelines
    pipelines = result["pipelines"]
    gh = next(p for p in pipelines if p["provider"] == "github_actions")
    assert "API_TOKEN" in gh["env_keys"]
    test_job = next(j for j in gh["jobs"] if j["id"] == "test")
    assert "STEP_TOKEN" in test_job["env_keys"]
    assert len(test_job["steps"]) == 2
    gl = next(p for p in pipelines if p["provider"] == "gitlab_ci")
    assert "test" in gl["stages"]
    assert "GITLAB_TOKEN" in gl["env_keys"]

    # Verify env_vars table
    env_map = {e["key"]: e for e in result["env_vars"]}
    assert env_map["APP_PORT"]["defined_in_example"] is True
    assert env_map["APP_PORT"]["missing_in_example"] is False
    assert any(u["file"] == "src/config.ts" for u in env_map["APP_PORT"]["used_in"])

    assert env_map["DATABASE_URL"]["defined_in_example"] is True
    assert any(u["file"] == "src/worker.py" for u in env_map["DATABASE_URL"]["used_in"])

    assert env_map["MISSING_API_KEY"]["defined_in_example"] is False
    assert env_map["MISSING_API_KEY"]["missing_in_example"] is True
    assert any(u["file"] == "src/config.ts" for u in env_map["MISSING_API_KEY"]["used_in"])

    assert "DB_PASS" in env_map
    assert "API_TOKEN" in env_map

    stats = result["stats"]
    assert stats["dockerfiles"] == 1
    assert stats["compose_services"] == 2
    assert stats["k8s_resources"] == 1
    assert stats["ci_pipelines"] == 2
    assert stats["missing_example_keys"] >= 1


def test_infra_scanner_respects_keep_file_and_rejects_symlinks(tmp_path: Path, index_project) -> None:
    root = tmp_path / "filtered_infra"
    _write(root, ".env.example", "PUBLIC_KEY=1\n")
    _write(root, "secret/docker-compose.yml", "services:\n  hidden:\n    image: redis\n")
    _write(root, "src/a.ts", "export const x = process.env.PUBLIC_KEY;\n")
    _write(root, "secret/b.ts", "export const y = process.env.HIDDEN_CODE_KEY;\n")

    outside = tmp_path / "outside.yml"
    outside.write_text("services:\n  evil:\n    image: evil\n", encoding="utf-8")
    with contextlib.suppress(OSError, NotImplementedError):
        os.symlink(outside, root / "docker-compose.yml")

    store, _, _ = index_project(root)
    res = build_infra_config(store, root, keep_file=lambda rel: not rel.startswith("secret/"))
    names = {c["name"] for c in res["containers"]}
    assert "hidden" not in names
    assert "evil" not in names
    env_keys = {e["key"] for e in res["env_vars"]}
    assert "PUBLIC_KEY" in env_keys
    assert "HIDDEN_CODE_KEY" not in env_keys
