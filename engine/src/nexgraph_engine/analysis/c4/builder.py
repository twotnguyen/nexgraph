"""Sinh mô hình kiến trúc C4 (Context, Container, Component) từ đồ thị SQLite và manifest an toàn.

- Tầng `analysis.c4`: chỉ đọc `GraphStore`, `core.paths`, `core.ids`, `core.schema`, hoặc `analysis.arch`
  theo một chiều; tuyệt đối không tạo vòng phụ thuộc với sibling `analysis.*`.
- Tuân thủ `keep_file` (`SourcePolicy`) trên mọi tệp, bảng DB, khối cộng đồng, cạnh và bằng chứng.
- Không bao giờ đọc giá trị bí mật trong `.env*` hoặc giá trị biến môi trường trong compose/CI.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import sqlite3
import tomllib
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.infra.scanner import build_deployment_view, build_infra_config
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_SCAN_BYTES = 256 * 1024
_MAX_SCAN_FILES = 256
_MAX_SCAN_DEPTH = 5
_MAX_COMPONENTS = 24
_MAX_EVIDENCE = 12

_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", ".venv", "venv", "node_modules", "dist", "build",
    "out", "target", "__pycache__", ".dart_tool", ".mypy_cache", ".pytest_cache",
})
_TEST_DIRS = frozenset({"test", "tests", "__tests__", "spec", "specs", "e2e", "integration_test"})
_NON_PROD_MANIFEST_DIRS = _TEST_DIRS | frozenset({
    "fixtures", "fixture", "testdata", "eval", "evals", "snapshots", "snapshot",
    "examples", "example", "benchmark", "benchmarks", "docs", "doc", "worked",
})
_NON_DOCKERFILE_EXTS = frozenset({
    ".dockerignore", ".md", ".markdown", ".txt", ".rst", ".json", ".yaml", ".yml",
    ".toml", ".xml", ".sh", ".ps1", ".bat", ".py", ".ts", ".js", ".go", ".rs",
    ".java", ".cs", ".lock", ".bak", ".orig", ".example", ".sample", ".template",
})
_TEST_FILE_RE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|dart|rb|rs)$|\.(test|spec)\.[^.]+$|Tests?\.(java|cs|kt|php)$)",
    re.IGNORECASE,
)
_DOC_OR_ASSET_EXTS = frozenset({
    ".md", ".markdown", ".rst", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".svg", ".ico", ".pdf", ".docx", ".xlsx", ".mp3", ".mp4", ".wav", ".lock",
})

_MANIFEST_NAMES = frozenset({
    "package.json", "pnpm-workspace.yaml", "pyproject.toml", "requirements.txt",
    "pubspec.yaml", "go.mod", "Cargo.toml", "pom.xml", "build.gradle",
    "build.gradle.kts", "composer.json", "Gemfile", "Package.swift",
})
_SAFE_ENV_EXAMPLE_NAMES = frozenset({".env.example", ".env.sample", ".env.template"})
_COMPOSE_RE = re.compile(r"^(?:docker-)?compose(?:[.-][a-z0-9_-]+)?\.ya?ml$", re.IGNORECASE)
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_DEV_OPTIONAL_GROUPS = frozenset({
    "dev", "test", "tests", "testing", "lint", "docs", "doc", "typing", "typecheck", "ci", "format",
})
_ENV_KEY_RE = re.compile(r"^\s*(?:export\s+)?([A-Z][A-Z0-9_]{1,80})\s*=", re.MULTILINE)
_YAML_IMAGE_RE = re.compile(r"^\s*image\s*:\s*['\"]?([^\s'\"#]+)", re.MULTILINE)
_YAML_ENV_ITEM_RE = re.compile(r"^\s*-\s*([A-Z][A-Z0-9_]{1,80})(?:\s*=.*)?$", re.MULTILINE)
_YAML_ENV_MAP_RE = re.compile(r"^\s*([A-Z][A-Z0-9_]{1,80})\s*:", re.MULTILINE)

_HTML_TAG_RE = re.compile(r"<[^>]*>")
_UNSAFE_TEXT_RE = re.compile(r'[\'"`<>{}\[\]#%;|&!\\\r\n\t]+')
_PLANTUML_LEVEL_INCLUDE = {
    "context": "C4_Context",
    "container": "C4_Container",
    "component": "C4_Component",
}
_MERMAID_LEVEL_HEADER = {
    "context": "C4Context",
    "container": "C4Container",
    "component": "C4Component",
}


@dataclass(frozen=True)
class _ServiceRule:
    name: str
    technology: str
    description_vi: str
    description_en: str
    is_db: bool
    dep_tokens: tuple[str, ...]
    image_tokens: tuple[str, ...]
    env_tokens: tuple[str, ...]


_EXTERNAL_SERVICE_RULES: tuple[_ServiceRule, ...] = (
    _ServiceRule(
        name="PostgreSQL",
        technology="PostgreSQL",
        description_vi="Cơ sở dữ liệu quan hệ PostgreSQL",
        description_en="PostgreSQL relational database",
        is_db=True,
        dep_tokens=("pg", "pg8000", "psycopg", "psycopg2", "asyncpg", "postgres", "postgresql", "npgsql"),
        image_tokens=("postgres", "postgis", "timescaledb"),
        env_tokens=("POSTGRES", "PGHOST", "PGDATABASE", "PGUSER"),
    ),
    _ServiceRule(
        name="MySQL",
        technology="MySQL / MariaDB",
        description_vi="Cơ sở dữ liệu quan hệ MySQL",
        description_en="MySQL relational database",
        is_db=True,
        dep_tokens=("mysql", "mysql2", "pymysql", "aiomysql", "mysqlclient", "mariadb"),
        image_tokens=("mysql", "mariadb"),
        env_tokens=("MYSQL_", "MARIADB_"),
    ),
    _ServiceRule(
        name="SQLite",
        technology="SQLite",
        description_vi="Cơ sở dữ liệu nhúng SQLite",
        description_en="Embedded SQLite database",
        is_db=True,
        dep_tokens=(
            "sqlite3", "better-sqlite3", "aiosqlite", "sqflite", "drift", "moor",
            "rusqlite", "bun:sqlite", "@effect/sql-sqlite-bun", "node:sqlite",
            "libsql", "@libsql/client", "sqlite-vec", "pysqlite3", "sqlite-utils",
        ),
        image_tokens=("sqlite",),
        env_tokens=("SQLITE_",),
    ),
    _ServiceRule(
        name="Neo4j",
        technology="Neo4j Graph DB",
        description_vi="Cơ sở dữ liệu đồ thị Neo4j",
        description_en="Neo4j graph database",
        is_db=True,
        dep_tokens=("neo4j", "neo4j-driver", "py2neo", "neomodel"),
        image_tokens=("neo4j",),
        env_tokens=("NEO4J_",),
    ),
    _ServiceRule(
        name="FalkorDB",
        technology="FalkorDB Graph DB",
        description_vi="Cơ sở dữ liệu đồ thị FalkorDB",
        description_en="FalkorDB graph database",
        is_db=True,
        dep_tokens=("falkordb", "falkordb-py"),
        image_tokens=("falkordb",),
        env_tokens=("FALKORDB_",),
    ),
    _ServiceRule(
        name="Kuzu",
        technology="Kuzu Embedded Graph DB",
        description_vi="Cơ sở dữ liệu đồ thị nhúng Kuzu",
        description_en="Kuzu embedded graph database",
        is_db=True,
        dep_tokens=("kuzu", "kuzu-wasm"),
        image_tokens=("kuzu",),
        env_tokens=("KUZU_",),
    ),
    _ServiceRule(
        name="Memgraph",
        technology="Memgraph Graph DB",
        description_vi="Cơ sở dữ liệu đồ thị Memgraph",
        description_en="Memgraph graph database",
        is_db=True,
        dep_tokens=("gqlalchemy", "mgclient"),
        image_tokens=("memgraph",),
        env_tokens=("MEMGRAPH_",),
    ),
    _ServiceRule(
        name="ArangoDB",
        technology="ArangoDB",
        description_vi="Cơ sở dữ liệu đa mô hình ArangoDB",
        description_en="ArangoDB multi-model graph database",
        is_db=True,
        dep_tokens=("python-arango", "arangojs", "pyarango"),
        image_tokens=("arangodb",),
        env_tokens=("ARANGO_",),
    ),
    _ServiceRule(
        name="Qdrant",
        technology="Qdrant Vector DB",
        description_vi="Cơ sở dữ liệu vector Qdrant",
        description_en="Qdrant vector database",
        is_db=True,
        dep_tokens=("qdrant-client", "@qdrant/js-client-rest"),
        image_tokens=("qdrant",),
        env_tokens=("QDRANT_",),
    ),
    _ServiceRule(
        name="Milvus",
        technology="Milvus Vector DB",
        description_vi="Cơ sở dữ liệu vector Milvus",
        description_en="Milvus vector database",
        is_db=True,
        dep_tokens=("pymilvus", "@zilliz/milvus2-sdk-node"),
        image_tokens=("milvus",),
        env_tokens=("MILVUS_",),
    ),
    _ServiceRule(
        name="LanceDB",
        technology="LanceDB Vector DB",
        description_vi="Cơ sở dữ liệu vector LanceDB",
        description_en="LanceDB embedded vector database",
        is_db=True,
        dep_tokens=("lancedb", "@lancedb/lancedb"),
        image_tokens=(),
        env_tokens=("LANCEDB_",),
    ),
    _ServiceRule(
        name="ChromaDB",
        technology="ChromaDB Vector DB",
        description_vi="Cơ sở dữ liệu vector ChromaDB",
        description_en="ChromaDB vector database",
        is_db=True,
        dep_tokens=("chromadb",),
        image_tokens=("chroma", "chromadb"),
        env_tokens=("CHROMA_",),
    ),
    _ServiceRule(
        name="Redis",
        technology="Redis",
        description_vi="Bộ nhớ đệm & hàng đợi Redis",
        description_en="Redis in-memory cache and store",
        is_db=True,
        dep_tokens=("redis", "ioredis", "aioredis", "stackexchange.redis", "go-redis", "predis"),
        image_tokens=("redis", "valkey"),
        env_tokens=("REDIS_",),
    ),
    _ServiceRule(
        name="MongoDB",
        technology="MongoDB",
        description_vi="Cơ sở dữ liệu tài liệu MongoDB",
        description_en="MongoDB document database",
        is_db=True,
        dep_tokens=("mongodb", "mongoose", "pymongo", "motor", "mongo-driver", "@nestjs/mongoose"),
        image_tokens=("mongo",),
        env_tokens=("MONGO_", "MONGODB_"),
    ),
    _ServiceRule(
        name="S3",
        technology="AWS S3 / Object Storage",
        description_vi="Lưu trữ đối tượng tương thích S3",
        description_en="S3-compatible object storage",
        is_db=False,
        dep_tokens=("@aws-sdk/client-s3", "aws-sdk", "boto3", "minio", "s3"),
        image_tokens=("minio", "localstack"),
        env_tokens=("S3_", "AWS_S3", "MINIO_"),
    ),
    _ServiceRule(
        name="Stripe",
        technology="Stripe API",
        description_vi="Cổng thanh toán Stripe",
        description_en="Stripe payment gateway",
        is_db=False,
        dep_tokens=("stripe", "@stripe/stripe-js"),
        image_tokens=(),
        env_tokens=("STRIPE_",),
    ),
    _ServiceRule(
        name="Firebase",
        technology="Firebase",
        description_vi="Dịch vụ nền tảng Firebase (Auth/Push/Storage)",
        description_en="Firebase platform services",
        is_db=False,
        dep_tokens=("firebase", "firebase-admin", "firebase_core", "firebase_auth", "cloud_firestore", "firebase_messaging"),
        image_tokens=(),
        env_tokens=("FIREBASE_",),
    ),
    _ServiceRule(
        name="Kafka",
        technology="Apache Kafka",
        description_vi="Hệ thống truyền thông điệp Apache Kafka",
        description_en="Apache Kafka event streaming",
        is_db=False,
        dep_tokens=("kafkajs", "kafka-python", "confluent-kafka", "aiokafka", "sarama", "spring-kafka"),
        image_tokens=("kafka", "redpanda"),
        env_tokens=("KAFKA_",),
    ),
    _ServiceRule(
        name="RabbitMQ",
        technology="RabbitMQ / AMQP",
        description_vi="Hàng đợi thông điệp RabbitMQ",
        description_en="RabbitMQ message broker",
        is_db=False,
        dep_tokens=("amqplib", "amqp-connection-manager", "pika", "aio-pika", "rabbitmq", "spring-rabbit"),
        image_tokens=("rabbitmq",),
        env_tokens=("RABBITMQ_", "AMQP_"),
    ),
    _ServiceRule(
        name="SMTP",
        technology="SMTP / Email",
        description_vi="Dịch vụ gửi email SMTP",
        description_en="SMTP email delivery service",
        is_db=False,
        dep_tokens=("nodemailer", "aiosmtplib", "sendgrid", "@sendgrid/mail", "resend", "postmark"),
        image_tokens=("mailhog", "mailpit"),
        env_tokens=("SMTP_", "SENDGRID_", "MAIL_", "RESEND_"),
    ),
    _ServiceRule(
        name="OAuth/OIDC",
        technology="OAuth 2.0 / OIDC",
        description_vi="Nhà cung cấp xác thực OAuth/OIDC",
        description_en="OAuth 2.0 / OpenID Connect identity provider",
        is_db=False,
        dep_tokens=("passport-oauth2", "passport-google-oauth20", "next-auth", "@auth/core", "authlib", "python-jose", "keycloak-connect"),
        image_tokens=("keycloak",),
        env_tokens=("OAUTH_", "OIDC_", "AUTH0_", "KEYCLOAK_", "COGNITO_"),
    ),
    _ServiceRule(
        name="LLM/OpenAI",
        technology="LLM / OpenAI API",
        description_vi="Dịch vụ mô hình ngôn ngữ lớn (LLM)",
        description_en="Large Language Model external API",
        is_db=False,
        dep_tokens=(
            "openai", "anthropic", "@anthropic-ai/sdk", "langchain", "llama-index",
            "google-generativeai", "google-genai", "@google/genai",
            "@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/google",
            "litellm", "pydantic-ai", "mistralai", "cohere", "groq", "ollama",
            "fastembed", "vllm",
        ),
        image_tokens=("ollama", "vllm"),
        env_tokens=("OPENAI_", "ANTHROPIC_", "GEMINI_", "LLM_"),
    ),
)

_WEB_UI_DEPS = frozenset({
    "react", "next", "vue", "nuxt", "svelte", "@sveltejs/kit", "@angular/core",
    "solid-js", "@solidjs/start", "astro", "preact", "qwik", "@builder.io/qwik",
    "remix", "@remix-run/react",
})
_API_DEPS = frozenset({
    "@nestjs/core", "express", "fastify", "hono", "koa", "fastapi", "django", "flask",
    "starlette", "aiohttp", "tornado", "litestar", "sanic",
    "gin-gonic/gin", "github.com/gin-gonic/gin", "gofiber/fiber", "github.com/gofiber/fiber",
    "labstack/echo", "github.com/labstack/echo", "axum", "actix-web", "rocket", "warp",
    "spring-boot", "spring-boot-starter-web", "microsoft.aspnetcore", "laravel/framework", "rails",
})
_WORKER_DEPS = frozenset({"bull", "bullmq", "celery", "dramatiq", "rq", "agenda", "temporalio", "sidekiq"})
_MOBILE_DEPS = frozenset({"flutter", "react-native", "expo"})
_DESKTOP_DEPS = frozenset({
    "electron", "@tauri-apps/api", "@tauri-apps/cli", "tauri", "gpui", "wails",
    "iced", "eframe", "egui", "pyqt6", "pyside6", "customtkinter", "gtk4",
})


def _tokenize_identifier(text: str) -> set[str]:
    spaced = _CAMEL_BOUNDARY_RE.sub(" ", text)
    return {tok for tok in re.split(r"[^a-z0-9]+", spaced.lower()) if tok}


def _is_dockerfile_name(name: str) -> bool:
    low = name.lower()
    if low == "dockerfile" or low.endswith(".dockerfile"):
        return True
    if low.startswith(("dockerfile.", "dockerfile-")):
        return not any(low.endswith(ext) for ext in _NON_DOCKERFILE_EXTS)
    return False


def _safe_text(raw: str | None, *, max_len: int = 80, fallback: str = "node") -> str:
    cleaned = _HTML_TAG_RE.sub("", str(raw or ""))
    cleaned = _UNSAFE_TEXT_RE.sub(" ", cleaned)
    cleaned = " ".join(cleaned.split()).strip()
    if not cleaned:
        return fallback
    if len(cleaned) > max_len:
        return cleaned[: max_len - 1].rstrip() + "…"
    return cleaned


def _is_test_file(rel: str, is_test_flag: int) -> bool:
    if is_test_flag:
        return True
    parts = rel.split("/")
    if any(p.lower() in _TEST_DIRS for p in parts[:-1]):
        return True
    return bool(_TEST_FILE_RE.search(parts[-1]))


def _collect_safe_config_files(root: Path, keep_file: Callable[[str], bool] | None) -> list[str]:
    found: list[str] = []
    if not root.is_dir():
        return found

    def walk(directory: Path, prefix: str, depth: int) -> None:
        if len(found) >= _MAX_SCAN_FILES or depth > _MAX_SCAN_DEPTH:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            if len(found) >= _MAX_SCAN_FILES:
                return
            try:
                if entry.is_symlink():
                    continue
                name = entry.name
                rel = f"{prefix}/{name}" if prefix else name
                if entry.is_file(follow_symlinks=False):
                    if keep_file is not None and not keep_file(rel):
                        continue
                    is_match = (
                        name in _MANIFEST_NAMES
                        or name.endswith(".csproj")
                        or name in _SAFE_ENV_EXAMPLE_NAMES
                        or bool(_COMPOSE_RE.match(name))
                        or _is_dockerfile_name(name)
                    )
                    if is_match:
                        found.append(rel)
                elif (
                    entry.is_dir(follow_symlinks=False)
                    and name.lower() not in _SKIP_DIRS
                    and name.lower() not in _NON_PROD_MANIFEST_DIRS
                    and (not name.startswith(".") or name == ".github")
                ):
                    subdirs.append((Path(entry.path), rel))
            except OSError:
                continue
        if depth < _MAX_SCAN_DEPTH:
            for sub_path, sub_rel in subdirs:
                walk(sub_path, sub_rel, depth + 1)

    walk(root, "", 0)
    return found


@dataclass
class _ScannedSignals:
    deps: dict[str, list[str]]
    images: dict[str, list[str]]
    env_keys: dict[str, list[str]]
    has_workspaces: bool = False
    has_cli_manifest: bool = False
    has_flutter: bool = False
    has_desktop: bool = False
    compose_services: set[str] | None = None
    has_manifest: bool = False


def _extract_package_json_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    try:
        data = json.loads(text)
    except ValueError:
        return
    if not isinstance(data, dict):
        return
    if "workspaces" in data:
        sig.has_workspaces = True
    if "bin" in data:
        sig.has_cli_manifest = True
    for sec in ("dependencies", "peerDependencies"):
        block = data.get(sec)
        if isinstance(block, dict):
            for pkg in block:
                low_pkg = str(pkg).lower()
                sig.deps.setdefault(low_pkg, []).append(rel)
                if low_pkg in _DESKTOP_DEPS:
                    sig.has_desktop = True
    # Only honor desktop/bundler framework markers from devDependencies without polluting external service rules.
    dev_block = data.get("devDependencies")
    if isinstance(dev_block, dict):
        for pkg in dev_block:
            low_pkg = str(pkg).lower()
            if low_pkg in _DESKTOP_DEPS:
                sig.has_desktop = True
                sig.deps.setdefault(low_pkg, []).append(rel)


def _record_py_dep_spec(raw_dep: str, rel: str, sig: _ScannedSignals) -> None:
    token = re.split(r"[<>=!~;\[\s@]", str(raw_dep).strip(), maxsplit=1)[0].lower().replace("_", "-")
    if token:
        sig.deps.setdefault(token, []).append(rel)


def _extract_poetry_deps(rel: str, poetry: dict[str, Any], sig: _ScannedSignals) -> None:
    if poetry.get("scripts"):
        sig.has_cli_manifest = True
    p_deps = poetry.get("dependencies")
    if isinstance(p_deps, dict):
        for pkg in p_deps:
            low_pkg = str(pkg).lower().replace("_", "-")
            if low_pkg != "python":
                sig.deps.setdefault(low_pkg, []).append(rel)
    groups = poetry.get("group")
    if isinstance(groups, dict):
        for grp, gcfg in groups.items():
            if str(grp).lower() in _DEV_OPTIONAL_GROUPS or not isinstance(gcfg, dict):
                continue
            gdeps = gcfg.get("dependencies")
            if isinstance(gdeps, dict):
                for pkg in gdeps:
                    sig.deps.setdefault(str(pkg).lower().replace("_", "-"), []).append(rel)


def _extract_pyproject_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    try:
        parsed = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return
    if not isinstance(parsed, dict):
        return
    project = parsed.get("project")
    if isinstance(project, dict):
        if project.get("scripts") or project.get("gui-scripts"):
            sig.has_cli_manifest = True
        for raw_dep in project.get("dependencies", []) or []:
            _record_py_dep_spec(str(raw_dep), rel, sig)
        opt_deps = project.get("optional-dependencies")
        if isinstance(opt_deps, dict):
            for grp, dep_list in opt_deps.items():
                if str(grp).lower() in _DEV_OPTIONAL_GROUPS or not isinstance(dep_list, list):
                    continue
                for raw_dep in dep_list:
                    _record_py_dep_spec(str(raw_dep), rel, sig)
    tool = parsed.get("tool")
    if isinstance(tool, dict) and isinstance(tool.get("poetry"), dict):
        _extract_poetry_deps(rel, tool["poetry"], sig)


def _extract_cargo_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    try:
        parsed = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return
    if not isinstance(parsed, dict):
        return
    if parsed.get("bin"):
        sig.has_cli_manifest = True
    ws = parsed.get("workspace")
    if isinstance(ws, dict):
        sig.has_workspaces = True
        ws_deps = ws.get("dependencies")
        if isinstance(ws_deps, dict):
            for crate in ws_deps:
                low = str(crate).lower()
                sig.deps.setdefault(low, []).append(rel)
                if low in _DESKTOP_DEPS:
                    sig.has_desktop = True
    for sec in ("dependencies",):
        block = parsed.get(sec)
        if isinstance(block, dict):
            for crate in block:
                low = str(crate).lower()
                sig.deps.setdefault(low, []).append(rel)
                if low in _DESKTOP_DEPS:
                    sig.has_desktop = True
    targets = parsed.get("target")
    if isinstance(targets, dict):
        for cfg in targets.values():
            if isinstance(cfg, dict) and isinstance(cfg.get("dependencies"), dict):
                for crate in cfg["dependencies"]:
                    low = str(crate).lower()
                    sig.deps.setdefault(low, []).append(rel)
                    if low in _DESKTOP_DEPS:
                        sig.has_desktop = True


def _extract_go_mod_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    in_req = False
    for raw in text.splitlines():
        line = raw.split("//", 1)[0].strip()
        if not line:
            continue
        if line.startswith("require (") or line == "require(":
            in_req = True
            continue
        if in_req:
            if line == ")":
                in_req = False
                continue
            mod = line.split()[0].lower()
            sig.deps.setdefault(mod, []).append(rel)
            if "/" in mod:
                sig.deps.setdefault(mod.rsplit("/", 1)[-1], []).append(rel)
        elif line.startswith("require "):
            rest = line[len("require "):].strip()
            if rest:
                mod = rest.split()[0].lower()
                sig.deps.setdefault(mod, []).append(rel)
                if "/" in mod:
                    sig.deps.setdefault(mod.rsplit("/", 1)[-1], []).append(rel)


def _extract_pubspec_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    in_deps = False
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line.startswith((" ", "\t")):
            key = line.split(":", 1)[0].strip().lower()
            in_deps = key == "dependencies"
            if key == "flutter":
                sig.has_flutter = True
                sig.deps.setdefault("flutter", []).append(rel)
            continue
        if in_deps:
            m = re.match(r"^\s{2}([a-zA-Z0-9_-]+)\s*:", line)
            if m:
                pkg = m.group(1).lower()
                sig.deps.setdefault(pkg, []).append(rel)
                if pkg == "flutter":
                    sig.has_flutter = True


def _extract_other_manifest_deps(name: str, rel: str, text: str, sig: _ScannedSignals) -> None:
    if name == "composer.json":
        try:
            data = json.loads(text)
        except ValueError:
            return
        if isinstance(data, dict) and isinstance(data.get("require"), dict):
            for pkg in data["require"]:
                sig.deps.setdefault(str(pkg).lower(), []).append(rel)
    elif name == "pom.xml":
        for blk in re.findall(r"<dependency>([\s\S]*?)</dependency>", text, re.IGNORECASE):
            if re.search(r"<scope>\s*test\s*</scope>", blk, re.IGNORECASE):
                continue
            art = re.search(r"<artifactId>\s*([^<\s]+)\s*</artifactId>", blk, re.IGNORECASE)
            if art:
                sig.deps.setdefault(art.group(1).lower(), []).append(rel)
    elif name in ("build.gradle", "build.gradle.kts"):
        for m in re.finditer(
            r"""\b(?:implementation|api|runtimeOnly|compileOnly)\s*[\(\s]+['"]([^'"]+)['"]""",
            text,
        ):
            parts = m.group(1).lower().split(":")
            if len(parts) >= 2:
                sig.deps.setdefault(parts[1], []).append(rel)
    elif name.endswith(".csproj"):
        for m in re.finditer(r"""<PackageReference\s+[^>]*Include\s*=\s*["']([^"']+)["']""", text, re.IGNORECASE):
            sig.deps.setdefault(m.group(1).lower(), []).append(rel)
    elif name == "Gemfile":
        for m in re.finditer(r"""(?m)^\s*gem\s+['"]([^'"]+)['"]""", text):
            sig.deps.setdefault(m.group(1).lower(), []).append(rel)
    elif name == "Package.swift":
        if re.search(r"\.executableTarget\b", text):
            sig.has_cli_manifest = True
        if re.search(r"\.macOS\b", text) and not re.search(r"\.iOS\b", text):
            sig.has_desktop = True
        for m in re.finditer(r"""\.package\([^)]*url:\s*["'][^"']+/([A-Za-z0-9_.-]+?)(?:\.git)?["']""", text):
            sig.deps.setdefault(m.group(1).lower(), []).append(rel)


def _extract_manifest_deps(rel: str, text: str, sig: _ScannedSignals) -> None:
    name = posixpath.basename(rel)
    if name == "package.json":
        _extract_package_json_deps(rel, text, sig)
    elif name == "pyproject.toml":
        _extract_pyproject_deps(rel, text, sig)
    elif name == "Cargo.toml":
        _extract_cargo_deps(rel, text, sig)
    elif name == "go.mod":
        _extract_go_mod_deps(rel, text, sig)
    elif name == "requirements.txt":
        for line in text.splitlines():
            clean = line.split("#", 1)[0].strip()
            if clean and not clean.startswith("-"):
                _record_py_dep_spec(clean, rel, sig)
    elif name == "pubspec.yaml":
        _extract_pubspec_deps(rel, text, sig)
    elif name == "pnpm-workspace.yaml":
        sig.has_workspaces = True
    else:
        _extract_other_manifest_deps(name, rel, text, sig)


def _scan_infra_config_file(rel: str, name: str, text: str, sig: _ScannedSignals) -> None:
    for img in _YAML_IMAGE_RE.findall(text):
        sig.images.setdefault(img.lower(), []).append(rel)
    # Chỉ trích TÊN khóa biến môi trường, không lấy giá trị
    for key in _YAML_ENV_ITEM_RE.findall(text):
        sig.env_keys.setdefault(key.upper(), []).append(rel)
    in_env_block = False
    env_indent = 0
    for line in text.splitlines():
        stripped = line.strip()
        indent = len(line) - len(line.lstrip())
        if stripped == "environment:":
            in_env_block = True
            env_indent = indent
            continue
        if in_env_block and stripped and not stripped.startswith("#"):
            if indent <= env_indent:
                in_env_block = False
            else:
                m_map = _YAML_ENV_MAP_RE.match(line)
                if m_map and m_map.group(1).isupper():
                    sig.env_keys.setdefault(m_map.group(1), []).append(rel)
    if _COMPOSE_RE.match(name):
        _scan_compose_services(text, sig)


def _scan_compose_services(text: str, sig: _ScannedSignals) -> None:
    in_services = False
    svc_indent: int | None = None
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        if stripped == "services:":
            in_services = True
            svc_indent = None
            continue
        if in_services:
            if indent == 0:
                in_services = False
                continue
            if svc_indent is None:
                svc_indent = indent
            if indent == svc_indent and stripped.endswith(":"):
                assert sig.compose_services is not None
                sig.compose_services.add(stripped[:-1].lower())


def _scan_root_signals(root: Path, keep_file: Callable[[str], bool] | None) -> _ScannedSignals:
    sig = _ScannedSignals(deps={}, images={}, env_keys={}, compose_services=set())
    for rel in _collect_safe_config_files(root, keep_file):
        name = posixpath.basename(rel)
        # Tuyệt đối không đọc `.env` / `.env.local` / `.env.production`
        if name.startswith(".env") and name not in _SAFE_ENV_EXAMPLE_NAMES:
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=MAX_SCAN_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        if name in _SAFE_ENV_EXAMPLE_NAMES:
            for key in _ENV_KEY_RE.findall(text):
                sig.env_keys.setdefault(key.upper(), []).append(rel)
        elif _COMPOSE_RE.match(name) or _is_dockerfile_name(name):
            sig.has_manifest = True
            _scan_infra_config_file(rel, name, text, sig)
        else:
            sig.has_manifest = True
            _extract_manifest_deps(rel, text, sig)
    return sig


def _load_allowed_graph(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    conn = store.conn
    allowed_ids: dict[int, str] = {}
    allowed_files: list[str] = []
    prod_files: list[str] = []
    file_langs: dict[str, str] = {}
    for r in conn.execute("SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"):
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        allowed_ids[int(r["ma_tep"])] = rel
        allowed_files.append(rel)
        lang = str(r["ngon_ngu"])
        file_langs[rel] = lang
        if not _is_test_file(rel, int(r["la_kiem_thu"])) and posixpath.splitext(rel)[1].lower() not in _DOC_OR_ASSET_EXTS:
            prod_files.append(rel)

    allowed_set = set(allowed_files)
    symbols_per_file: Counter[str] = Counter()
    node_kinds: Counter[str] = Counter()
    config_keys: dict[str, str] = {}
    node_labels: list[tuple[str, str, str, int | None]] = []

    for r in conn.execute("SELECT ma_tep, loai_nut, nhan, ten_day_du, dong_bat_dau FROM nut"):
        ma_tep = r["ma_tep"]
        if ma_tep is None:
            continue
        node_rel = allowed_ids.get(int(ma_tep))
        if node_rel is None:
            continue
        kind = str(r["loai_nut"])
        label = str(r["nhan"])
        node_kinds[kind] += 1
        if kind != NodeKind.FILE.value:
            symbols_per_file[node_rel] += 1
        if kind == NodeKind.CONFIG_KEY.value:
            config_keys[label.upper()] = node_rel
        node_labels.append((node_rel, kind, label, r["dong_bat_dau"]))

    db_sources: list[tuple[str, str | None]] = []
    for r in conn.execute(
        "SELECT b.nguon, t.duong_dan_tuong_doi AS file FROM db_bang b LEFT JOIN tep t ON t.ma_tep = b.ma_tep"
    ):
        f = r["file"]
        if f is None or (f != EXTERNAL_FILE and f in allowed_set):
            db_sources.append((str(r["nguon"]), f))

    unresolved_refs: list[tuple[str, str]] = []
    for r in conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file, tc.ten_tham_chieu"
        " FROM tham_chieu_chua_phan_giai tc"
        " JOIN nut n ON n.ma_nut = tc.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE tc.loai_tham_chieu = 'IMPORTS'"
    ):
        f = str(r["file"])
        if f in allowed_set:
            unresolved_refs.append((f, str(r["ten_tham_chieu"]).lower()))

    file_edges: list[tuple[str, str, str, int]] = []
    edge_types = (
        EdgeType.IMPORTS.value,
        EdgeType.CALLS.value,
        EdgeType.REFERENCES.value,
        EdgeType.HTTP_CALLS.value,
        EdgeType.HANDLES.value,
    )
    marks = ",".join("?" * len(edge_types))
    for r in conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS src, td.duong_dan_tuong_doi AS dst, c.loai_canh, count(*) AS cnt"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
        f"   AND c.loai_canh IN ({marks})"
        " GROUP BY 1, 2, 3",
        edge_types,
    ):
        s, d = str(r["src"]), str(r["dst"])
        if s in allowed_set and d in allowed_set:
            file_edges.append((s, d, str(r["loai_canh"]), int(r["cnt"])))

    return {
        "allowed_ids": allowed_ids,
        "allowed_files": allowed_files,
        "allowed_set": allowed_set,
        "prod_files": prod_files,
        "file_langs": file_langs,
        "symbols_per_file": symbols_per_file,
        "node_kinds": node_kinds,
        "config_keys": config_keys,
        "node_labels": node_labels,
        "db_sources": db_sources,
        "unresolved_refs": unresolved_refs,
        "file_edges": file_edges,
    }


def _match_external_service_rule(
    rule: _ServiceRule,
    signals: _ScannedSignals,
    graph: dict[str, Any],
    db_src_names: set[str],
) -> tuple[str | None, str | None]:
    for tok in rule.dep_tokens:
        if tok in signals.deps:
            return signals.deps[tok][0], "EXTRACTED"
    for img, files in signals.images.items():
        if any(tok in img for tok in rule.image_tokens):
            return files[0], "EXTRACTED"
    if rule.name == "PostgreSQL" and "postgres" in db_src_names:
        return next((f for s, f in graph["db_sources"] if s == "postgres" and f), None), "EXTRACTED"
    if rule.name == "SQLite" and "sqlite" in db_src_names:
        return next((f for s, f in graph["db_sources"] if s == "sqlite" and f), None), "EXTRACTED"
    for ref_file, ref_name in graph["unresolved_refs"]:
        base_mod = ref_name.split(".", 1)[0].split("/", 1)[0]
        if ref_name in rule.dep_tokens or base_mod in rule.dep_tokens:
            return ref_file, "EXTRACTED"
    for env_key, files in signals.env_keys.items():
        if any(env_key.startswith(pfx) or pfx in env_key for pfx in rule.env_tokens):
            return files[0], "INFERRED"
    for cfg_key, cfg_file in graph["config_keys"].items():
        if any(cfg_key.startswith(pfx) or pfx in cfg_key for pfx in rule.env_tokens):
            return cfg_file, "INFERRED"
    return None, None


def _detect_external_services(
    signals: _ScannedSignals,
    graph: dict[str, Any],
    *,
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    services: list[dict[str, Any]] = []
    evidence: list[dict[str, Any]] = []
    db_src_names = {src for src, _ in graph["db_sources"]}

    for rule in _EXTERNAL_SERVICE_RULES:
        matched_file, confidence = _match_external_service_rule(rule, signals, graph, db_src_names)
        if confidence is not None:
            slug = re.sub(r"[^a-z0-9]+", "_", rule.name.lower()).strip("_")
            desc = rule.description_vi if locale == "vi" else rule.description_en
            services.append({
                "id": f"ext:{slug}",
                "label": rule.name,
                "kind": "external_service",
                "role": "database" if rule.is_db else "external",
                "technology": rule.technology,
                "description": desc,
                "confidence": confidence,
                "is_db": rule.is_db,
                "file": matched_file,
                "line": 1 if matched_file else None,
            })
            if matched_file and len(evidence) < _MAX_EVIDENCE:
                evidence.append({"file": matched_file, "line": 1, "label": f"{rule.name} ({confidence})"})

    # Nếu có db_bang (SQL/Prisma/ORM) nhưng chưa khớp engine DB cụ thể nào, thêm Relational DB mặc định.
    if graph["db_sources"] and not any(s["is_db"] for s in services):
        f = next((file for _, file in graph["db_sources"] if file), None)
        services.append({
            "id": "ext:database",
            "label": "SQL Database",
            "kind": "external_service",
            "role": "database",
            "technology": "SQL / ORM",
            "description": "Cơ sở dữ liệu SQL được khai báo trong mã nguồn" if locale == "vi" else "SQL database inferred from schema",
            "confidence": "INFERRED",
            "is_db": True,
            "file": f,
            "line": 1 if f else None,
        })

    return services, evidence


_ADMIN_FILE_TOKENS = frozenset({"admin", "backoffice", "moderator", "rbac", "superuser", "sysadmin", "staff"})
_ADMIN_LABEL_TOKENS = frozenset({"admin", "backoffice", "moderator", "rbac", "superuser", "sysadmin"})


def _has_admin_signal(prod_files: list[str], node_labels: list[tuple[str, str, str, int | None]]) -> bool:
    prod_set = set(prod_files)
    for f in prod_files:
        if _tokenize_identifier(f) & _ADMIN_FILE_TOKENS:
            return True
    for node_rel, _, label, _ in node_labels:
        if node_rel not in prod_set:
            continue
        toks = _tokenize_identifier(label)
        if toks & _ADMIN_LABEL_TOKENS:
            return True
        if ("permission" in toks or "permissions" in toks) and bool(toks & {"role", "roles", "user", "users", "guard", "check", "policy", "auth"}):
            return True
    return False


def _detect_actors(
    signals: _ScannedSignals,
    graph: dict[str, Any],
    *,
    locale: str,
) -> list[dict[str, Any]]:
    if not graph["allowed_files"] and not signals.deps:
        return []
    dep_keys = set(signals.deps)
    prod_files = graph["prod_files"]
    node_kinds = graph["node_kinds"]
    has_web = (
        bool(dep_keys & _WEB_UI_DEPS)
        or node_kinds[NodeKind.SCREEN.value] > 0
        or node_kinds[NodeKind.WIDGET.value] > 0
        or any(f.lower().endswith((".tsx", ".jsx", ".vue", ".svelte", ".astro")) for f in prod_files)
    )
    has_api = bool(dep_keys & _API_DEPS) or node_kinds[NodeKind.ROUTE.value] > 0
    has_mobile = signals.has_flutter or bool(dep_keys & _MOBILE_DEPS)
    has_desktop = signals.has_desktop or bool(dep_keys & _DESKTOP_DEPS) or any(
        seg in ("desktop", "electron", "tauri", "src-tauri")
        for f in prod_files
        for seg in f.lower().split("/")[:-1]
    )
    has_cli = signals.has_cli_manifest or any(
        "/cmd/" in f or f.startswith("cmd/") or posixpath.basename(f) in ("cli.py", "cli.ts", "main.rs")
        for f in prod_files
    )
    has_mcp = any(k in dep_keys for k in ("mcp", "fastmcp", "@modelcontextprotocol/sdk"))

    has_admin = _has_admin_signal(prod_files, graph["node_labels"])

    actors: list[dict[str, Any]] = []
    if has_web or has_mobile or has_desktop or has_api:
        if has_desktop and not (has_web or has_mobile):
            user_tech = "Desktop App"
        elif has_web or has_mobile:
            user_tech = "Web / Mobile / HTTP"
        else:
            user_tech = "HTTP / Client"
        actors.append({
            "id": "actor:user",
            "label": "User",
            "kind": "actor",
            "role": "user",
            "technology": user_tech,
            "description": "Người dùng cuối tương tác với hệ thống" if locale == "vi" else "End user interacting with the system",
            "confidence": "INFERRED",
            "file": None,
            "line": None,
        })
    if has_admin:
        actors.append({
            "id": "actor:admin",
            "label": "Admin",
            "kind": "actor",
            "role": "admin",
            "technology": "Admin / RBAC",
            "description": "Quản trị viên hệ thống" if locale == "vi" else "System administrator",
            "confidence": "INFERRED",
            "file": None,
            "line": None,
        })
    if has_cli or has_mcp or has_api or not actors:
        actors.append({
            "id": "actor:developer",
            "label": "Developer",
            "kind": "actor",
            "role": "developer",
            "technology": "CLI / API / MCP" if has_mcp else ("CLI" if has_cli else "Library / SDK"),
            "description": "Lập trình viên dùng CLI/API/MCP" if locale == "vi" else "Developer consuming CLI, API, or library",
            "confidence": "INFERRED",
            "file": None,
            "line": None,
        })
    return actors


def _assign_file_container(rel: str, graph: dict[str, Any], signals: _ScannedSignals) -> str:
    low = rel.lower()
    parts = low.split("/")
    dep_keys = set(signals.deps)
    has_api = bool(dep_keys & _API_DEPS) or graph["node_kinds"][NodeKind.ROUTE.value] > 0
    has_desktop = signals.has_desktop or bool(dep_keys & _DESKTOP_DEPS)

    if any(seg in ("worker", "workers", "jobs", "queues", "queue", "consumers") for seg in parts[:-1]) or "worker" in posixpath.basename(low):
        return "cont:worker"
    if any(seg in ("desktop", "electron", "tauri", "src-tauri") for seg in parts[:-1]):
        return "cont:desktop"
    if any(seg in ("mobile", "flutter", "ios", "android") for seg in parts[:-1]) or (
        low.endswith(".dart") and signals.has_flutter
    ):
        return "cont:mobile"
    if any(seg in ("cli", "cmd") for seg in parts[:-1]) or posixpath.basename(low) in ("cli.py", "cli.ts"):
        return "cont:cli"
    if any(seg in ("web", "frontend", "client", "renderer", "pages", "screens", "widgets", "components", "views", "ui") for seg in parts[:-1]) or low.endswith((".tsx", ".jsx", ".vue", ".svelte", ".astro")):
        return "cont:web"
    if any(seg in ("api", "backend", "server", "controllers", "routes", "routers", "endpoints") for seg in parts[:-1]):
        return "cont:api"
    if has_api and any(seg in ("services", "repositories", "models", "domain", "application", "infrastructure") for seg in parts[:-1]):
        return "cont:api"
    if has_desktop:
        return "cont:desktop"
    if signals.has_flutter or bool(dep_keys & _MOBILE_DEPS):
        return "cont:mobile"
    if has_api:
        return "cont:api"
    if bool(dep_keys & _WEB_UI_DEPS):
        return "cont:web"
    if signals.has_cli_manifest:
        return "cont:cli"
    return "cont:library"


def _add_actor_container_edges(
    actors: list[dict[str, Any]],
    cont_ids: set[str],
    add_edge: Callable[..., None],
) -> None:
    for actor in actors:
        aid = actor["id"]
        if aid == "actor:developer":
            target = (
                "cont:cli" if "cont:cli" in cont_ids
                else ("cont:api" if "cont:api" in cont_ids else ("cont:library" if "cont:library" in cont_ids else None))
            )
            if target:
                lbl = "Runs commands" if target == "cont:cli" else ("Calls API" if target == "cont:api" else "Imports / Uses")
                tech = "CLI" if target == "cont:cli" else ("HTTP" if target == "cont:api" else "Library / SDK")
                add_edge(aid, target, lbl, tech)
            continue
        matched_ui = False
        for ui_cont, tech in (("cont:web", "HTTPS"), ("cont:mobile", "Mobile"), ("cont:desktop", "Desktop")):
            if ui_cont in cont_ids:
                add_edge(aid, ui_cont, "Uses", tech)
                matched_ui = True
        if not matched_ui and "cont:api" in cont_ids:
            add_edge(aid, "cont:api", "Requests", "HTTPS")


def _build_container_edges(
    cont_ids: set[str],
    file_to_cont: dict[str, str],
    graph: dict[str, Any],
    actors: list[dict[str, Any]],
    ext_services: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    edges: list[dict[str, Any]] = []
    seen_edges: set[tuple[str, str]] = set()

    def add_edge(src: str, dst: str, label: str, tech: str = "", count: int = 1, conf: str = "INFERRED") -> None:
        if src == dst or (src, dst) in seen_edges:
            return
        seen_edges.add((src, dst))
        edges.append({
            "id": f"e:{len(edges)}",
            "source": src,
            "target": dst,
            "label": label,
            "technology": tech,
            "count": count,
            "confidence": conf,
        })

    pair_counts: Counter[tuple[str, str]] = Counter()
    for src_f, dst_f, _, cnt in graph["file_edges"]:
        sc, dc = file_to_cont.get(src_f), file_to_cont.get(dst_f)
        if sc and dc and sc != dc:
            pair_counts[(sc, dc)] += cnt
    for (sc, dc), cnt in sorted(pair_counts.items()):
        add_edge(sc, dc, "Calls / Imports", "Code", count=cnt, conf="EXTRACTED")

    _add_actor_container_edges(actors, cont_ids, add_edge)

    for ui_cont in ("cont:web", "cont:mobile", "cont:desktop"):
        if ui_cont in cont_ids and "cont:api" in cont_ids:
            add_edge(ui_cont, "cont:api", "API requests", "JSON/HTTP")
    if "cont:api" in cont_ids and "cont:worker" in cont_ids:
        add_edge("cont:api", "cont:worker", "Enqueues jobs", "Queue")
    runners: list[str] = [r for r in ("cont:api", "cont:worker") if r in cont_ids]
    if not runners:
        runners = [str(r) for r in ("cont:cli", "cont:desktop", "cont:library") if r in cont_ids][:1]
    for runner in runners:
        if "cont:database" in cont_ids:
            add_edge(runner, "cont:database", "Reads/Writes", "DB/Storage")
        if "cont:cache" in cont_ids:
            add_edge(runner, "cont:cache", "Caches/PubSub", "Redis")
        for svc in ext_services:
            if not svc["is_db"]:
                add_edge(runner, svc["id"], "Integrates", svc["technology"], conf=svc["confidence"])

    return edges


def _build_containers(
    signals: _ScannedSignals,
    graph: dict[str, Any],
    actors: list[dict[str, Any]],
    ext_services: list[dict[str, Any]],
    *,
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, list[str]]]:
    dep_keys = set(signals.deps)
    compose = signals.compose_services or set()
    files_by_cont: dict[str, list[str]] = defaultdict(list)
    for rel in graph["prod_files"]:
        files_by_cont[_assign_file_container(rel, graph, signals)].append(rel)

    hint_checks = (
        ("cont:web", bool(dep_keys & _WEB_UI_DEPS)),
        ("cont:desktop", signals.has_desktop or bool(dep_keys & _DESKTOP_DEPS)),
        ("cont:api", bool(dep_keys & _API_DEPS) or graph["node_kinds"][NodeKind.ROUTE.value] > 0),
        ("cont:worker", bool(dep_keys & _WORKER_DEPS) or any("worker" in s for s in compose)),
        ("cont:mobile", signals.has_flutter or bool(dep_keys & _MOBILE_DEPS)),
        ("cont:cli", signals.has_cli_manifest),
    )
    for cid, present in hint_checks:
        if present and cid not in files_by_cont:
            files_by_cont[cid] = []

    db_svcs = [s for s in ext_services if s["is_db"] and s["label"] != "Redis"]
    has_cache = any(s["label"] == "Redis" for s in ext_services) or any("redis" in s for s in compose)

    specs = (
        ("cont:web", "Web App", "container", "Web UI", "Ứng dụng giao diện Web", "Web frontend application"),
        ("cont:desktop", "Desktop App", "container", "Desktop", "Ứng dụng máy tính để bàn", "Desktop application"),
        ("cont:mobile", "Mobile App", "container", "Mobile", "Ứng dụng di động", "Mobile client application"),
        ("cont:api", "API Server", "container", "HTTP / Backend", "Máy chủ API & xử lý nghiệp vụ", "Backend API & business logic server"),
        ("cont:worker", "Worker / Queue", "container", "Background Worker", "Tiến trình chạy nền & hàng đợi", "Asynchronous worker & queue processor"),
        ("cont:cli", "CLI Tool", "container", "CLI", "Công cụ dòng lệnh", "Command-line interface tool"),
        ("cont:library", "Library / Core", "container", "Library", "Thư viện & lõi xử lý", "Core library & modules"),
    )
    containers: list[dict[str, Any]] = []
    for cid, label, kind, tech, desc_vi, desc_en in specs:
        if cid not in files_by_cont:
            continue
        cfiles = files_by_cont[cid]
        containers.append({
            "id": cid,
            "label": label,
            "kind": kind,
            "role": cid.split(":", 1)[1],
            "technology": tech,
            "description": desc_vi if locale == "vi" else desc_en,
            "confidence": "EXTRACTED" if cfiles else "INFERRED",
            "files_count": len(cfiles),
            "symbols_count": sum(graph["symbols_per_file"][f] for f in cfiles),
            "file": cfiles[0] if cfiles else None,
            "line": 1 if cfiles else None,
        })

    if db_svcs or graph["db_sources"]:
        db_tech = ", ".join(s["label"] for s in db_svcs) or "SQL Database"
        containers.append({
            "id": "cont:database",
            "label": "Database",
            "kind": "container_db",
            "role": "database",
            "technology": db_tech,
            "description": "Cơ sở dữ liệu chính" if locale == "vi" else "Primary application database",
            "confidence": "EXTRACTED" if any(s["confidence"] == "EXTRACTED" for s in db_svcs) or graph["db_sources"] else "INFERRED",
            "files_count": 0,
            "symbols_count": len(graph["db_sources"]),
            "file": next((s["file"] for s in db_svcs if s.get("file")), None),
            "line": 1,
        })
    if has_cache:
        containers.append({
            "id": "cont:cache",
            "label": "Cache",
            "kind": "container_db",
            "role": "cache",
            "technology": "Redis",
            "description": "Bộ nhớ đệm trong RAM" if locale == "vi" else "In-memory cache store",
            "confidence": next((s["confidence"] for s in ext_services if s["label"] == "Redis"), "INFERRED"),
            "files_count": 0,
            "symbols_count": 0,
            "file": next((s["file"] for s in ext_services if s["label"] == "Redis"), None),
            "line": 1,
        })

    if not containers and graph["allowed_files"]:
        containers.append({
            "id": "cont:library",
            "label": "Library / Core",
            "kind": "container",
            "role": "library",
            "technology": "Application",
            "description": "Thư viện & ứng dụng chính" if locale == "vi" else "Core library & application",
            "confidence": "INFERRED",
            "files_count": len(graph["prod_files"]),
            "symbols_count": sum(graph["symbols_per_file"].values()),
            "file": graph["allowed_files"][0],
            "line": 1,
        })

    cont_ids = {c["id"] for c in containers}
    file_to_cont = {f: cid for cid, fs in files_by_cont.items() for f in fs if cid in cont_ids}
    edges = _build_container_edges(cont_ids, file_to_cont, graph, actors, ext_services)
    return containers, edges, {cid: list(files_by_cont.get(cid, ())) for cid in cont_ids}


def _localize_community_name(name: str, locale: str) -> str:
    if locale != "en":
        return name
    if name.startswith("Cụm quanh "):
        return "Cluster around " + name[len("Cụm quanh "):]
    if name.startswith("Cụm "):
        return "Cluster " + name[len("Cụm "):]
    return name


def _build_components(
    store: GraphStore,
    graph: dict[str, Any],
    *,
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, list[str]]]:
    conn = store.conn
    allowed_set = graph["allowed_set"]
    prod_set = set(graph["prod_files"])
    active_set = prod_set if prod_set else allowed_set

    # 1. Đọc từ `khoi_kien_truc` + `nut` (lọc qua `keep_file` và loại cụm chỉ chứa test)
    comm_files: dict[int, list[str]] = defaultdict(list)
    for r in conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = 'file' AND n.ma_khoi IS NOT NULL ORDER BY t.duong_dan_tuong_doi"
    ):
        f = str(r["file"])
        if f in active_set:
            comm_files[int(r["ma_khoi"])].append(f)

    comm_meta = {
        int(r["ma_khoi"]): (str(r["ten"]), r["mo_ta"])
        for r in conn.execute("SELECT ma_khoi, ten, mo_ta FROM khoi_kien_truc ORDER BY ma_khoi")
    }

    components: list[dict[str, Any]] = []
    file_to_comp: dict[str, str] = {}
    comp_files_map: dict[str, list[str]] = {}

    if comm_files:
        ordered = sorted(comm_files.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:_MAX_COMPONENTS]
        for cid, files in ordered:
            raw_name, desc = comm_meta.get(cid, (f"Block {cid}", None))
            name = _localize_community_name(raw_name, locale)
            comp_id = f"comp:{cid}"
            comp_files_map[comp_id] = list(files)
            for f in files:
                file_to_comp[f] = comp_id
            components.append({
                "id": comp_id,
                "label": name,
                "kind": "component",
                "role": "community",
                "technology": "Module / Community",
                "description": desc or (f"{len(files)} tệp trong khối kiến trúc" if locale == "vi" else f"{len(files)} files in block"),
                "confidence": "EXTRACTED",
                "files_count": len(files),
                "symbols_count": sum(graph["symbols_per_file"][f] for f in files),
                "file": files[0],
                "line": 1,
            })
    elif graph["prod_files"]:
        # Dự phòng nếu khoi_kien_truc chưa phân cụm: gom theo thư mục cấp 1–2 trên tập tệp hợp lệ
        buckets: dict[str, list[str]] = defaultdict(list)
        for f in graph["prod_files"]:
            parts = f.split("/")
            key = "/".join(parts[:2]) if len(parts) > 2 else (parts[0] if len(parts) > 1 else posixpath.splitext(parts[0])[0])
            buckets[key].append(f)
        for idx, (key, files) in enumerate(sorted(buckets.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:_MAX_COMPONENTS]):
            comp_id = f"comp:dir_{idx}"
            comp_files_map[comp_id] = list(files)
            for f in files:
                file_to_comp[f] = comp_id
            components.append({
                "id": comp_id,
                "label": key,
                "kind": "component",
                "role": "directory",
                "technology": "Module",
                "description": f"{len(files)} tệp" if locale == "vi" else f"{len(files)} files",
                "confidence": "INFERRED",
                "files_count": len(files),
                "symbols_count": sum(graph["symbols_per_file"][f] for f in files),
                "file": files[0],
                "line": 1,
            })

    edge_counts: Counter[tuple[str, str, str]] = Counter()
    for src_f, dst_f, etype, cnt in graph["file_edges"]:
        sc, dc = file_to_comp.get(src_f), file_to_comp.get(dst_f)
        if sc and dc and sc != dc:
            edge_counts[(sc, dc, etype)] += cnt

    pair_totals: Counter[tuple[str, str]] = Counter()
    pair_types: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for (sc, dc, etype), cnt in edge_counts.items():
        pair_totals[(sc, dc)] += cnt
        pair_types[(sc, dc)][etype] += cnt

    edges: list[dict[str, Any]] = []
    for (sc, dc), total in sorted(pair_totals.items(), key=lambda kv: (-kv[1], kv[0])):
        top_types = ", ".join(t for t, _ in pair_types[(sc, dc)].most_common(2))
        edges.append({
            "id": f"ce:{len(edges)}",
            "source": sc,
            "target": dc,
            "label": f"{total} ({top_types})",
            "technology": top_types,
            "count": total,
            "confidence": "EXTRACTED",
        })
    return components, edges, comp_files_map


def export_c4_mermaid(data: dict[str, Any], level: str) -> str:
    """Xuất một mức C4 (`context` | `container` | `component`) sang chuỗi Mermaid C4 hợp lệ & đã thoát ký tự."""
    if level not in _MERMAID_LEVEL_HEADER:
        raise ValueError(f"Mức C4 không hợp lệ: {level!r}")
    lvl_data = (data.get("levels") or {}).get(level) or {}
    nodes = lvl_data.get("nodes") or []
    edges = lvl_data.get("edges") or []
    project_name = _safe_text(str(data.get("project_name") or "NexGraph System"), max_len=64, fallback="System")

    lines: list[str] = [
        _MERMAID_LEVEL_HEADER[level],
        f"    title {_safe_text(f'{project_name} - {level.title()}', max_len=80)}",
    ]
    id_map: dict[str, str] = {}
    for idx, node in enumerate(nodes):
        mid = f"c{idx}"
        id_map[str(node["id"])] = mid
        label = _safe_text(node.get("label"), max_len=48, fallback="Node")
        tech = _safe_text(node.get("technology"), max_len=40, fallback="")
        desc = _safe_text(node.get("description"), max_len=72, fallback="")
        kind = str(node.get("kind") or "")
        if kind == "actor":
            lines.append(f'    Person({mid}, "{label}", "{desc}")')
        elif kind == "system":
            lines.append(f'    System({mid}, "{label}", "{desc}")')
        elif kind == "external_service":
            lines.append(f'    System_Ext({mid}, "{label}", "{desc}")')
        elif kind == "container_db":
            lines.append(f'    ContainerDb({mid}, "{label}", "{tech or "DB"}", "{desc}")')
        elif kind == "container":
            lines.append(f'    Container({mid}, "{label}", "{tech or "Service"}", "{desc}")')
        else:
            lines.append(f'    Component({mid}, "{label}", "{tech or "Module"}", "{desc}")')

    for edge in edges:
        src = id_map.get(str(edge.get("source")))
        dst = id_map.get(str(edge.get("target")))
        if not src or not dst or src == dst:
            continue
        elabel = _safe_text(edge.get("label"), max_len=48, fallback="uses")
        etech = _safe_text(edge.get("technology"), max_len=32, fallback="")
        if etech:
            lines.append(f'    Rel({src}, {dst}, "{elabel}", "{etech}")')
        else:
            lines.append(f'    Rel({src}, {dst}, "{elabel}")')
    return "\n".join(lines) + "\n"


def export_c4_plantuml(data: dict[str, Any], level: str) -> str:
    """Xuất một mức C4 sang PlantUML C4 offline (`!include <C4/...>`, không dùng CDN ngoài)."""
    if level not in _PLANTUML_LEVEL_INCLUDE:
        raise ValueError(f"Mức C4 không hợp lệ: {level!r}")
    lvl_data = (data.get("levels") or {}).get(level) or {}
    nodes = lvl_data.get("nodes") or []
    edges = lvl_data.get("edges") or []
    project_name = _safe_text(str(data.get("project_name") or "NexGraph System"), max_len=64, fallback="System")

    lines: list[str] = [
        "@startuml",
        f"!include <C4/{_PLANTUML_LEVEL_INCLUDE[level]}>",
        f"title {_safe_text(f'{project_name} - {level.title()}', max_len=80)}",
    ]
    id_map: dict[str, str] = {}
    for idx, node in enumerate(nodes):
        pid = f"c{idx}"
        id_map[str(node["id"])] = pid
        label = _safe_text(node.get("label"), max_len=48, fallback="Node")
        tech = _safe_text(node.get("technology"), max_len=40, fallback="")
        desc = _safe_text(node.get("description"), max_len=72, fallback="")
        kind = str(node.get("kind") or "")
        if kind == "actor":
            lines.append(f'Person({pid}, "{label}", "{desc}")')
        elif kind == "system":
            lines.append(f'System({pid}, "{label}", "{desc}")')
        elif kind == "external_service":
            lines.append(f'System_Ext({pid}, "{label}", "{desc}")')
        elif kind == "container_db":
            lines.append(f'ContainerDb({pid}, "{label}", "{tech or "DB"}", "{desc}")')
        elif kind == "container":
            lines.append(f'Container({pid}, "{label}", "{tech or "Service"}", "{desc}")')
        else:
            lines.append(f'Component({pid}, "{label}", "{tech or "Module"}", "{desc}")')

    for edge in edges:
        src = id_map.get(str(edge.get("source")))
        dst = id_map.get(str(edge.get("target")))
        if not src or not dst or src == dst:
            continue
        elabel = _safe_text(edge.get("label"), max_len=48, fallback="uses")
        etech = _safe_text(edge.get("technology"), max_len=32, fallback="")
        if etech:
            lines.append(f'Rel({src}, {dst}, "{elabel}", "{etech}")')
        else:
            lines.append(f'Rel({src}, {dst}, "{elabel}")')
    lines.append("@enduml")
    return "\n".join(lines) + "\n"


_C4_PROJECTIONS = frozenset({"structure", "sequence", "deployment"})
_C4_LEVELS = frozenset({"context", "container", "component"})


def _collect_runtime_observations(
    store: GraphStore,
    allowed_set: set[str],
) -> tuple[set[str], set[str]]:
    """Thu thập tập nút/tệp thật sự có bằng chứng quan sát lúc chạy (nếu đã nạp vết chạy)."""
    obs_nodes: set[str] = set()
    obs_files: set[str] = set()
    conn = store.conn
    try:
        rows = conn.execute(
            "SELECT q.ma_nut_nguon, q.ma_nut_dich, t.duong_dan_tuong_doi AS rel"
            " FROM vet_chay_quan_sat q LEFT JOIN tep t ON t.ma_tep = q.ma_tep"
        ).fetchall()
        for r in rows:
            rel = str(r["rel"]) if r["rel"] else None
            if rel and rel not in allowed_set:
                continue
            if rel:
                obs_files.add(rel)
            if r["ma_nut_nguon"]:
                obs_nodes.add(str(r["ma_nut_nguon"]))
            if r["ma_nut_dich"]:
                obs_nodes.add(str(r["ma_nut_dich"]))
    except sqlite3.OperationalError:
        pass

    for r in conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich, ts.duong_dan_tuong_doi AS sfile, td.duong_dan_tuong_doi AS dfile"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'RUNTIME_CALLS' OR c.loai_con = 'runtime_trace'"
    ).fetchall():
        sf, df = r["sfile"], r["dfile"]
        if (sf and sf not in allowed_set) or (df and df not in allowed_set):
            continue
        if sf:
            obs_files.add(str(sf))
        if df:
            obs_files.add(str(df))
        obs_nodes.add(str(r["ma_nut_nguon"]))
        obs_nodes.add(str(r["ma_nut_dich"]))
    return obs_nodes, obs_files


def _collect_file_static_and_flows(
    store: GraphStore,
    allowed_set: set[str],
) -> tuple[dict[str, tuple[str, str]], dict[str, list[int]], dict[str, list[str]]]:
    conn = store.conn
    static_by_file: dict[str, tuple[str, str]] = {}
    routes_by_file: dict[str, list[str]] = defaultdict(list)
    for r in conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, t.duong_dan_tuong_doi AS rel"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY CASE n.loai_nut WHEN 'route' THEN 0 WHEN 'class' THEN 1 WHEN 'function' THEN 2 WHEN 'file' THEN 3 ELSE 4 END, n.dong_bat_dau"
    ).fetchall():
        rel = str(r["rel"])
        if rel not in allowed_set:
            continue
        pk = str(r["ma_nut"])
        nid = str(r["id_nut"])
        if rel not in static_by_file:
            static_by_file[rel] = (nid, pk)
        if str(r["loai_nut"]) == NodeKind.ROUTE.value:
            routes_by_file[rel].append(nid)

    flows_by_file: dict[str, list[int]] = defaultdict(list)
    for r in conn.execute(
        "SELECT l.ma_luong, t.duong_dan_tuong_doi AS rel"
        " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao JOIN tep t ON t.ma_tep = n.ma_tep"
    ).fetchall():
        rel = str(r["rel"])
        if rel in allowed_set:
            flows_by_file[rel].append(int(r["ma_luong"]))

    for r in conn.execute(
        "SELECT b.ma_luong, t.duong_dan_tuong_doi AS rel"
        " FROM buoc_luong b JOIN nut n ON n.ma_nut = b.ma_nut JOIN tep t ON t.ma_tep = n.ma_tep"
    ).fetchall():
        rel = str(r["rel"])
        if rel in allowed_set and int(r["ma_luong"]) not in flows_by_file[rel]:
            flows_by_file[rel].append(int(r["ma_luong"]))

    return static_by_file, flows_by_file, routes_by_file


def _match_deployment_ids(
    node: dict[str, Any],
    node_files: list[str],
    infra_cfg: dict[str, Any],
    deploy_view: dict[str, Any],
) -> list[str]:
    """Khớp nút C4 với workload/OCI/CI workflow theo ngữ cảnh thư mục, tách biệt namespace trùng tên."""
    dep_ids: list[str] = []
    traces = deploy_view.get("entry_traces") or []
    artifacts = deploy_view.get("artifacts") or []
    containers = infra_cfg.get("containers") or []

    # Ánh xạ file -> các workload khớp qua build_context (cấm đoán mò khi thiếu build_context)
    matched_wl: set[tuple[str, str]] = set()
    for art in artifacts:
        bctx = str(art.get("build_context") or "").strip("./")
        wl_name = art.get("workload_name")
        ns = str(art.get("namespace") or "default")
        if bctx and bctx != "." and any(f.startswith(f"{bctx}/") or f == bctx for f in node_files):
            if wl_name:
                matched_wl.add((ns, str(wl_name)))
            if art.get("workflow_file"):
                wf_id = f"ci:{art['workflow_file']}"
                if wf_id not in dep_ids:
                    dep_ids.append(wf_id)
            img_ref = f"oci:{art['image']}:{art['tag']}" if art.get("tag") else f"oci:{art['image']}"
            if img_ref not in dep_ids:
                dep_ids.append(img_ref)

    for tr in traces:
        ns = str(tr.get("namespace") or "default")
        wl_id = str(tr.get("workload_id") or "")
        # Kiểm tra entry_node_id hoặc matched_wl có thuộc đúng namespace/workload này không
        wl_short = wl_id.rsplit(":", 1)[-1] if ":" in wl_id else wl_id
        if (ns, wl_short) in matched_wl:
            if wl_id and wl_id not in dep_ids:
                dep_ids.append(wl_id)
            if tr.get("workflow_file"):
                wf_id = f"ci:{tr['workflow_file']}"
                if wf_id not in dep_ids:
                    dep_ids.append(wf_id)

    # Nếu chưa có build_context con cụ thể và nút là container root (hoặc db/cache), khớp theo image/file
    if not dep_ids and node.get("kind") in ("container", "container_db"):
        n_role = str(node.get("role") or "")
        n_tech = str(node.get("technology") or "").lower()
        for ctr in containers:
            cid = str(ctr.get("id") or "")
            c_bctx = str(ctr.get("build_context") or "").strip("./")
            if c_bctx and c_bctx != "." and node_files and not any(f.startswith(f"{c_bctx}/") for f in node_files):
                continue
            imgs = " ".join(str(x).lower() for x in (ctr.get("images") or ()))
            is_db_match = n_role in ("database", "cache") and any(
                tok in imgs for tok in n_tech.replace(",", " ").split()
            )
            is_api_match = n_role == "api" and not c_bctx and str(ctr.get("name") or "") in ("api", "web", "app")
            if (is_db_match or is_api_match) and cid and cid not in dep_ids:
                dep_ids.append(cid)

    return dep_ids


def _build_projection_data(
    store: GraphStore,
    root_path: Path,
    *,
    projection: Literal["structure", "sequence", "deployment"],
    level: Literal["context", "container", "component"],
    levels_data: dict[str, Any],
    node_files_map: dict[str, list[str]],
    graph: dict[str, Any],
    signals: _ScannedSignals,
    keep_file: Callable[[str], bool] | None,
    locale: str,
) -> dict[str, Any]:
    allowed_set = graph["allowed_set"]
    obs_nodes, obs_files = _collect_runtime_observations(store, allowed_set)
    static_by_file, flows_by_file, routes_by_file = _collect_file_static_and_flows(store, allowed_set)

    infra_cfg: dict[str, Any] = {}
    deploy_view: dict[str, Any] = {}
    if projection == "deployment":
        infra_cfg = build_infra_config(store, root_path, keep_file=keep_file, lang=locale)
        deploy_view = build_deployment_view(store, root_path, keep_file=keep_file, lang=locale)
        has_infra_manifest = bool(
            (infra_cfg.get("containers") or [])
            or (infra_cfg.get("pipelines") or [])
            or (infra_cfg.get("oci_artifacts") or [])
            or signals.has_manifest
        )
    else:
        has_infra_manifest = signals.has_manifest

    missing_manifests = not has_infra_manifest
    unobserved_runtime = not bool(obs_nodes or obs_files)

    links: list[dict[str, Any]] = []
    target_nodes = (levels_data.get(level) or {}).get("nodes") or []
    for node in target_nodes:
        nid = str(node["id"])
        n_files = list(node_files_map.get(nid, ()))
        if not n_files and node.get("file"):
            n_files = [str(node["file"])]
        n_files = [f for f in n_files if f in allowed_set]

        static_pair = next((static_by_file[f] for f in n_files if f in static_by_file), None)
        static_node_id = static_pair[0] if static_pair else None
        static_node_pk = static_pair[1] if static_pair else None
        flow_ids = sorted({fid for f in n_files for fid in flows_by_file.get(f, ())})
        route_ids = sorted({rid for f in n_files for rid in routes_by_file.get(f, ())})
        deployment_ids: list[str] = []
        if projection == "deployment" and not missing_manifests:
            deployment_ids = _match_deployment_ids(node, n_files, infra_cfg, deploy_view)

        is_observed = (static_node_pk in obs_nodes) or any(f in obs_files for f in n_files)
        if is_observed:
            provenance = "observed"
        elif node.get("confidence") == "EXTRACTED" or deployment_ids or flow_ids or route_ids:
            provenance = "declared"
        else:
            provenance = "inferred"

        links.append({
            "c4_node_id": nid,
            "static_node_id": static_node_id,
            "provenance": provenance,
            "flow_ids": flow_ids,
            "deployment_ids": deployment_ids,
            "route_ids": route_ids,
        })

    return {
        "projection": projection,
        "level": level,
        "links": links,
        "unobserved_runtime": unobserved_runtime,
        "missing_manifests": missing_manifests,
    }


def build_c4(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
    projection: Literal["structure", "sequence", "deployment"] | None = None,
    level: Literal["context", "container", "component"] = "container",
) -> dict[str, Any]:
    """Dựng 3 mức sơ đồ kiến trúc C4 (Context, Container, Component) kèm Mermaid và PlantUML."""
    if projection is not None and projection not in _C4_PROJECTIONS:
        raise ValueError(f"Chế độ chiếu C4 không hợp lệ: {projection!r}")
    if level not in _C4_LEVELS:
        raise ValueError(f"Mức C4 không hợp lệ: {level!r}")

    locale = "en" if lang == "en" else "vi"
    root_path = Path(root)
    signals = _scan_root_signals(root_path, keep_file)
    graph = _load_allowed_graph(store, keep_file)

    project_name = root_path.name or "System"
    sys_node = {
        "id": "sys:main",
        "label": project_name,
        "kind": "system",
        "role": "system",
        "technology": "Software System",
        "description": "Hệ thống phần mềm chính" if locale == "vi" else "Primary software system",
        "confidence": "EXTRACTED" if graph["allowed_files"] else "INFERRED",
        "file": graph["allowed_files"][0] if graph["allowed_files"] else None,
        "line": 1 if graph["allowed_files"] else None,
    }

    actors = _detect_actors(signals, graph, locale=locale)
    ext_services, evidence = _detect_external_services(signals, graph, locale=locale)

    ctx_nodes = [*actors, sys_node, *ext_services]
    ctx_edges: list[dict[str, Any]] = []
    for actor in actors:
        ctx_edges.append({
            "id": f"cx:{len(ctx_edges)}",
            "source": actor["id"],
            "target": sys_node["id"],
            "label": "Uses",
            "technology": actor["technology"],
            "count": 1,
            "confidence": actor["confidence"],
        })
    for svc in ext_services:
        ctx_edges.append({
            "id": f"cx:{len(ctx_edges)}",
            "source": sys_node["id"],
            "target": svc["id"],
            "label": "Reads/Writes" if svc["is_db"] else "Integrates with",
            "technology": svc["technology"],
            "count": 1,
            "confidence": svc["confidence"],
        })

    containers, cont_edges, cont_files_map = _build_containers(signals, graph, actors, ext_services, locale=locale)
    # Ở mức Container cũng giữ các actor và dịch vụ ngoài (non-DB) để Rel khớp hoàn chỉnh
    non_db_exts = [s for s in ext_services if not s["is_db"]]
    cont_nodes = [*actors, *containers, *non_db_exts]

    components, comp_edges, comp_files_map = _build_components(store, graph, locale=locale)

    for comp in components[:4]:
        if comp.get("file") and len(evidence) < _MAX_EVIDENCE:
            evidence.append({"file": comp["file"], "line": 1, "label": comp["label"]})

    levels_data: dict[str, Any] = {
        "context": {"nodes": ctx_nodes, "edges": ctx_edges},
        "container": {"nodes": cont_nodes, "edges": cont_edges},
        "component": {"nodes": components, "edges": comp_edges},
    }
    data: dict[str, Any] = {
        "project_name": project_name,
        "levels": levels_data,
        "stats": {
            "actors": len(actors),
            "external_services": len(ext_services),
            "containers": len(containers),
            "components": len(components),
            "edges": len(ctx_edges) + len(cont_edges) + len(comp_edges),
        },
        "evidence": evidence,
    }
    data["mermaid"] = {
        lvl: export_c4_mermaid(data, lvl) for lvl in ("context", "container", "component")
    }
    data["plantuml"] = {
        lvl: export_c4_plantuml(data, lvl) for lvl in ("context", "container", "component")
    }
    if projection is not None:
        node_files_map: dict[str, list[str]] = {
            **cont_files_map,
            **comp_files_map,
            "sys:main": list(graph["prod_files"] or graph["allowed_files"]),
        }
        data["projection"] = projection
        data["level"] = level
        data["projection_data"] = _build_projection_data(
            store,
            root_path,
            projection=projection,
            level=level,
            levels_data=levels_data,
            node_files_map=node_files_map,
            graph=graph,
            signals=signals,
            keep_file=keep_file,
            locale=locale,
        )
    return data
