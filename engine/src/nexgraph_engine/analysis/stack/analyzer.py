"""Phân tích Tech Stack & Phụ thuộc từ manifest/lockfile và đồ thị nhập khẩu SQLite (100% offline)."""
from __future__ import annotations

import json
import posixpath
import re
import threading
import tomllib
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.stack.release_manifest import inspect_release_manifests
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.sources.manifests import ManifestDependency, ManifestScanResult, scan_manifests
from nexgraph_engine.storage.store.graph_store import GraphStore

VALID_CATEGORIES: tuple[str, ...] = (
    "web",
    "orm_db",
    "ui",
    "state",
    "test",
    "build_cli",
    "security_auth",
    "ai_ml",
    "observability",
    "other",
)

RADAR_RINGS: tuple[str, ...] = ("Adopt", "Trial", "Assess", "Hold")
_STACK_SECTIONS = frozenset({"usage", "deprecations", "release_manifest"})

_CATEGORY_PACKAGES: dict[str, frozenset[str]] = {
    "web": frozenset({
        "express", "fastify", "hono", "@hono/node-server", "elysia", "koa",
        "@nestjs/core", "@nestjs/common", "@nestjs/platform-express", "@nestjs/platform-fastify",
        "next", "nuxt", "fastapi", "starlette", "sse-starlette", "uvicorn", "gunicorn",
        "django", "djangorestframework", "flask", "aiohttp", "sanic", "tornado", "litestar",
        "axios", "got", "ky", "ofetch", "node-fetch", "undici", "httpx", "requests", "urllib3",
        "@trpc/server", "@trpc/client", "trpc",
        "github.com/gin-gonic/gin", "github.com/gofiber/fiber", "github.com/labstack/echo",
        "github.com/go-chi/chi", "axum", "actix-web", "rocket", "warp", "reqwest", "hyper", "tower",
        "laravel/framework", "symfony/http-foundation", "rails", "sinatra", "puma", "vapor",
        "dio", "http", "shelf", "retrofit", "okhttp",
    }),
    "orm_db": frozenset({
        "prisma", "@prisma/client", "typeorm", "drizzle-orm", "drizzle-kit", "sequelize",
        "mongoose", "knex", "pg", "mysql2", "sqlite3", "better-sqlite3", "bun:sqlite", "node:sqlite",
        "@libsql/client", "libsql", "@effect/sql", "@effect/sql-sqlite-bun", "ioredis", "redis",
        "sqlalchemy", "alembic", "sqlmodel", "tortoise-orm", "peewee", "psycopg", "psycopg2",
        "psycopg2-binary", "asyncpg", "pymongo", "motor", "beanie", "duckdb",
        "neo4j", "kuzu", "falkordb", "lancedb", "pymilvus", "pgvector", "python-arango", "arango",
        "rusqlite", "sqlite-vec", "gorm.io/gorm", "diesel", "sqlx", "sea-orm",
        "sqflite", "drift", "hive", "isar",
        "microsoft.entityframeworkcore", "dapper", "npgsql", "activerecord",
    }),
    "ui": frozenset({
        "react", "react-dom", "react-router", "react-router-dom", "vue", "vue-router",
        "svelte", "@sveltejs/kit", "@angular/core", "solid-js", "@solidjs/router", "@solidjs/start",
        "@solidjs/meta", "astro", "preact", "electron", "@tauri-apps/api", "gpui",
        "tailwindcss", "lucide-react", "@radix-ui/react-dialog", "class-variance-authority",
        "clsx", "tailwind-merge", "framer-motion", "motion", "@xyflow/react", "reactflow",
        "@mui/material", "antd", "chakra-ui", "shadcn-ui", "flutter", "cupertino_icons",
        "go_router", "flutter_svg", "cached_network_image", "jinja2", "markupsafe",
    }),
    "state": frozenset({
        "redux", "@reduxjs/toolkit", "react-redux", "zustand", "mobx", "mobx-react",
        "recoil", "jotai", "valtio", "pinia", "vuex", "xstate", "@tanstack/react-query",
        "@tanstack/solid-query", "@tanstack/vue-query", "nanostores", "swr",
        "bloc", "flutter_bloc", "riverpod", "flutter_riverpod", "hooks_riverpod",
        "provider", "get", "mobx_codegen",
    }),
    "test": frozenset({
        "jest", "vitest", "mocha", "chai", "supertest", "playwright", "@playwright/test",
        "cypress", "@testing-library/react", "@testing-library/jest-dom", "msw", "happy-dom", "jsdom",
        "pytest", "pytest-cov", "pytest-xdist", "pytest-asyncio", "pytest-mock", "testcontainers",
        "unittest2", "hypothesis", "coverage", "tox", "respx", "responses",
        "flutter_test", "mocktail", "mockito", "bloc_test", "xunit", "nunit", "moq",
        "fluentassertions", "coverlet.collector", "microsoft.net.test.sdk",
        "github.com/stretchr/testify", "phpunit/phpunit", "rspec", "rspec-rails", "tokio-test",
        "insta", "proptest", "criterion",
    }),
    "build_cli": frozenset({
        "typescript", "ts-node", "tsx", "bun", "vite", "webpack", "rollup", "esbuild", "parcel",
        "turbo", "tsup", "swc", "@swc/core", "babel", "@babel/core", "eslint", "prettier",
        "biome", "@biomejs/biome", "oxlint", "stylelint", "ruff", "mypy", "pyright", "black",
        "isort", "flake8", "hatchling", "setuptools", "poetry-core", "flit-core", "maturin",
        "pyo3", "nuitka", "build", "pyinstaller", "commander", "yargs", "chalk",
        "click", "typer", "rich", "argparse", "cobra", "clap", "flutter_lints", "build_runner",
        "nodemon", "concurrently", "cross-env", "rimraf",
        "zod", "valibot", "pydantic", "pydantic-settings", "effect", "@effect/cli",
        "@effect/platform", "tokio", "serde", "serde_json", "serde-json", "anyhow", "thiserror",
        "rayon", "tree-sitter", "ast-grep-py", "@bufbuild/protobuf", "protobuf",
        "vitepress", "mkdocs", "mkdocs-material",
    }),
    "security_auth": frozenset({
        "jsonwebtoken", "jose", "passport", "passport-jwt", "bcrypt", "bcryptjs", "argon2",
        "helmet", "cors", "csurf", "express-rate-limit", "@nestjs/jwt", "@nestjs/passport",
        "pyjwt", "python-jose", "passlib", "cryptography", "authlib", "itsdangerous",
        "oauthlib", "pyotp", "keycloak", "next-auth", "better-auth", "@auth/core", "lucia",
        "clerk", "firebase-auth", "devise", "tymon/jwt-auth", "sanctum", "pynacl", "bandit",
    }),
    "ai_ml": frozenset({
        "openai", "@anthropic-ai/sdk", "anthropic", "langchain", "@langchain/core", "llamaindex",
        "transformers", "torch", "pytorch", "tensorflow", "keras", "scikit-learn", "numpy",
        "pandas", "scipy", "xgboost", "lightgbm", "chromadb", "pinecone", "qdrant-client",
        "tiktoken", "sentence-transformers", "fastembed", "ollama", "google-generativeai",
        "google-genai", "@google/genai", "ai", "@ai-sdk/openai", "@ai-sdk/anthropic",
        "@ai-sdk/google", "@ai-sdk/react", "@ai-sdk/core", "pydantic-ai", "litellm",
        "cohere", "voyageai", "huggingface-hub", "huggingface_hub", "tokenizers", "onnxruntime",
        "faster-whisper", "rapidfuzz", "jieba", "mcp", "@modelcontextprotocol/sdk", "fastmcp",
        "networkx", "igraph", "leidenalg", "graspologic",
    }),
    "observability": frozenset({
        "@opentelemetry/api", "@opentelemetry/sdk-node", "opentelemetry-api", "opentelemetry-sdk",
        "prom-client", "prometheus-client", "winston", "pino", "morgan", "loguru", "structlog",
        "@sentry/node", "@sentry/react", "sentry-sdk", "datadog", "ddtrace", "newrelic",
        "elastic-apm", "bunyan", "tracing", "tracing-subscriber", "langfuse", "langsmith",
    }),
}

_IMPORT_ALIASES: dict[str, tuple[str, ...]] = {
    "pyyaml": ("yaml",),
    "pillow": ("pil",),
    "beautifulsoup4": ("bs4",),
    "scikit-learn": ("sklearn",),
    "python-dotenv": ("dotenv",),
    "pyjwt": ("jwt",),
    "python-jose": ("jose",),
    "opencv-python": ("cv2",),
    "psycopg2-binary": ("psycopg2",),
    "mysqlclient": ("mysqldb",),
    "attrs": ("attr",),
    "python-dateutil": ("dateutil",),
    "python-multipart": ("multipart",),
    "python-arango": ("arango",),
    "google-generativeai": ("google.generativeai", "google"),
    "google-genai": ("google.genai", "google"),
    "djangorestframework": ("rest_framework",),
    "llama-github": ("llama_github",),
    "tree-sitter": ("tree_sitter",),
    "pydantic-settings": ("pydantic_settings",),
    "pydantic-ai": ("pydantic_ai",),
    "qdrant-client": ("qdrant_client",),
    "sse-starlette": ("sse_starlette",),
    "huggingface-hub": ("huggingface_hub",),
    "mem0ai": ("mem0",),
    "@nestjs/core": ("@nestjs/core",),
    "@nestjs/common": ("@nestjs/common",),
}

_DEPRECATED_INFO: dict[str, tuple[str, str, str | None]] = {
    "moment": ("Legacy date library in maintenance mode", "Migrate to date-fns, dayjs, or Temporal", "moment()"),
    "request": ("Deprecated HTTP client (unmaintained)", "Migrate to undici, native fetch, or axios", "request()"),
    "request-promise": ("Deprecated promise wrapper around request", "Migrate to undici, native fetch, or axios", "rp()"),
    "tslint": ("Deprecated linter replaced by ESLint", "Migrate to eslint and typescript-eslint", None),
    "node-sass": ("Deprecated LibSass binding", "Migrate to sass (Dart Sass)", None),
    "enzyme": ("Unmaintained React test renderer", "Migrate to @testing-library/react", "shallow/mount"),
    "protractor": ("End-of-life Angular E2E runner", "Migrate to Playwright or Cypress", None),
    "bower": ("Deprecated frontend package manager", "Migrate dependencies to npm/pnpm", None),
    "babel-eslint": ("Deprecated parser package", "Migrate to @babel/eslint-parser", None),
    "nose": ("Unmaintained Python test runner", "Migrate to pytest", None),
    "optparse": ("Deprecated Python CLI option parser", "Migrate to argparse or typer", "OptionParser"),
    "mock": ("Backport superseded by stdlib unittest.mock", "Use unittest.mock from Python standard library", "mock.patch"),
    "pkg_resources": ("Deprecated setuptools runtime API", "Use importlib.metadata / importlib.resources", "resource_filename"),
}
_DEPRECATED_PACKAGES = frozenset(_DEPRECATED_INFO)

_IMPLICIT_RUNTIME_TOOLS = frozenset({
    "prisma", "alembic", "uvicorn", "gunicorn", "reflect-metadata", "tslib",
    "zone.js", "source-map-support", "flutter", "flutter_localizations",
    "cupertino_icons", "drizzle-kit", "nodemon", "tsx", "ts-node",
})

_ESTABLISHED_DEV_TOOLS = frozenset({
    "pytest", "pytest-cov", "pytest-xdist", "vitest", "jest", "playwright",
    "@playwright/test", "typescript", "eslint", "prettier", "ruff", "mypy",
    "flutter_test", "flutter_lints", "phpunit/phpunit", "rspec",
})

_EXPERIMENTAL_VER_RE = re.compile(r"(?:^0\.0\.|alpha|beta|rc\d|\bcanary\b|\bdev\b)", re.IGNORECASE)
_MAX_EVIDENCE = 12
_MAX_USAGE_PACKAGES = 500
_MAX_MANIFEST_SCAN_BYTES = 256 * 1024
_MAX_LOCK_SCAN_BYTES = 4 * 1024 * 1024
_MAX_GRADLE_CAP_LINES = 500

_JS_EXTS = frozenset({".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"})
_PY_EXTS = frozenset({".py"})

_JS_REEXPORT_RE = re.compile(
    r"""^\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]"""
)
_JS_IMPORT_RE = re.compile(
    r"""^\s*import\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]"""
)
_JS_REQUIRE_LITERAL_RE = re.compile(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""")
_JS_DYNAMIC_LIT_RE = re.compile(r"""\b(?:import|require\.resolve)\s*\(\s*['"]([^'"]+)['"]\s*\)""")
_JS_DYNAMIC_CALL_RE = re.compile(r"""\b(?:import|require|require\.resolve)\s*\(\s*(?!['"])([^)]+)\)""")

_PY_FROM_IMPORT_RE = re.compile(r"""^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$""")
_PY_IMPORT_RE = re.compile(r"""^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)""")
_PY_DYNAMIC_LIT_RE = re.compile(
    r"""\b(?:importlib\.import_module|import_module|__import__)\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]"""
)
_PY_DYNAMIC_CALL_RE = re.compile(
    r"""\b(?:importlib\.import_module|import_module|__import__)\s*\(\s*(?!['"])([^)]+)\)"""
)
_STR_LITERAL_RE = re.compile(r"""['"]([A-Za-z0-9_@./-]{2,80})['"]""")
_WHEEL_TAG_RE = re.compile(r"([a-z0-9_.]+)-(cp\d+|py[23]|pp\d+)-([a-z0-9_]+)-([a-z0-9_]+)\.whl", re.IGNORECASE)
_GRADLE_CAP_RE = re.compile(r"""requireCapability\s*\(\s*['"]([^'"]+)['"]\s*\)""")


_PKG_TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9]+")

_CATEGORY_SCOPE_PREFIXES: tuple[tuple[tuple[str, ...], str], ...] = (
    (("@opentelemetry/", "opentelemetry-", "@sentry/"), "observability"),
    (("@auth/", "@clerk/"), "security_auth"),
    (("@prisma/", "@effect/sql", "@libsql/"), "orm_db"),
    (("@langchain/", "@anthropic-ai/", "@ai-sdk/", "@modelcontextprotocol/"), "ai_ml"),
    (("@reduxjs/", "@tanstack/"), "state"),
    (("@testing-library/", "@playwright/", "@vitest/", "pytest-"), "test"),
    (("@biomejs/", "@swc/", "@babel/", "@ast-grep/", "@bufbuild/", "@effect/", "tree-sitter-"), "build_cli"),
    (("@radix-ui/", "@mui/", "@angular/", "@sveltejs/", "@solidjs/", "@astrojs/", "@tauri-apps/", "@headlessui/", "@mantine/", "@chakra-ui/"), "ui"),
    (("@nestjs/", "@hono/", "@trpc/", "spring-boot-starter-web"), "web"),
)

_CATEGORY_TOKENS: tuple[tuple[frozenset[str], str], ...] = (
    (frozenset({"opentelemetry", "sentry", "prometheus", "winston", "pino", "loguru", "structlog", "ddtrace", "tracing", "telemetry", "langfuse", "langsmith"}), "observability"),
    (frozenset({"auth", "oauth", "oauth2", "jwt", "pyjwt", "bcrypt", "bcryptjs", "argon2", "passport", "crypto", "cryptography", "security", "keycloak", "clerk", "lucia", "sanctum", "devise"}), "security_auth"),
    (frozenset({"prisma", "typeorm", "sequelize", "mongoose", "sqlalchemy", "sqlmodel", "gorm", "efcore", "entityframework", "entityframeworkcore", "drizzle", "sqlite", "sqlite3", "rusqlite", "postgres", "postgresql", "psycopg", "psycopg2", "asyncpg", "redis", "ioredis", "pymongo", "neo4j", "kuzu", "falkordb", "lancedb", "pymilvus", "milvus", "pgvector", "duckdb", "libsql", "arango"}), "orm_db"),
    (frozenset({"openai", "anthropic", "langchain", "llamaindex", "llama", "torch", "pytorch", "tensorflow", "keras", "whisper", "huggingface", "rag", "lightrag", "vector", "qdrant", "chromadb", "pinecone", "tiktoken", "transformers", "fastembed", "genai", "litellm", "cohere", "voyageai", "mcp", "fastmcp", "ollama"}), "ai_ml"),
    (frozenset({"redux", "zustand", "riverpod", "bloc", "pinia", "vuex", "jotai", "recoil", "mobx", "xstate", "valtio", "nanostores"}), "state"),
    (frozenset({"pytest", "vitest", "jest", "junit", "xunit", "nunit", "rspec", "phpunit", "playwright", "cypress", "testify", "mocktail", "mockito", "testcontainers", "hypothesis", "coverage"}), "test"),
    (frozenset({"eslint", "prettier", "webpack", "vite", "babel", "rollup", "esbuild", "ruff", "mypy", "pyright", "gradle", "maven", "lint", "linter", "biome", "oxlint", "typer", "click", "clap", "cobra", "maturin", "pyo3", "nuitka", "pyinstaller", "tsup", "swc", "turbo", "protobuf", "zod", "valibot", "pydantic", "tokio", "serde", "bun"}), "build_cli"),
    (frozenset({"react", "vue", "svelte", "angular", "solid", "solidjs", "astro", "flutter", "tailwind", "tailwindcss", "radix", "mui", "antd", "chakra", "shadcn", "ui", "lucide", "mantine", "headlessui"}), "ui"),
    (frozenset({"express", "fastapi", "starlette", "nestjs", "django", "flask", "aiohttp", "sanic", "tornado", "litestar", "hono", "fastify", "koa", "ktor", "axum", "actix", "fiber", "laravel", "rails", "vapor", "http", "httpx", "axios", "reqwest", "uvicorn", "gunicorn", "trpc"}), "web"),
)


def categorize_package(name: str, *, is_dev: bool = False) -> str:
    """Phân loại thư viện vào đúng 10 nhóm chuẩn (so khớp theo gói chính xác, prefix scope hoặc token độc lập)."""
    low = name.strip().lower()
    if low.startswith(("@types/", "types-")):
        return "build_cli"

    for cat, pkg_set in _CATEGORY_PACKAGES.items():
        if low in pkg_set:
            return cat

    for prefixes, cat in _CATEGORY_SCOPE_PREFIXES:
        if low.startswith(prefixes):
            return cat

    tokens = frozenset(t for t in _PKG_TOKEN_SPLIT_RE.split(low) if t)
    for tok_set, cat in _CATEGORY_TOKENS:
        if tokens & tok_set:
            return cat

    if is_dev and (tokens & {"test", "tests", "testing", "spec", "mock"}):
        return "test"
    return "other"


def _is_implicit_or_tooling(name: str, category: str, is_dev: bool) -> bool:
    low = name.strip().lower()
    if is_dev or category in ("test", "build_cli"):
        return True
    return low.startswith(("@types/", "types-")) or low in _IMPLICIT_RUNTIME_TOOLS


_GO_PKG_REF_PREFIX = "go_pkg_"

# Hệ sinh thái mà tên gói không suy ra được từ mã nguồn: Bundler tự `require` mọi gem trong Gemfile,
# Composer nạp theo namespace PSR-4 (`laravel/framework` → `Illuminate\…`). Không đếm được ⇒ không kết luận "không dùng".
_USAGE_UNTRACKED_ECOSYSTEMS = frozenset({"rubygems", "composer"})


def _canonical_import_tokens(raw_target: str) -> set[str]:
    """Tạo tập tên module/gói ứng viên từ một đích import trong đồ thị."""
    target = raw_target.strip()
    for prefix in ("export:", "part:", "package:"):
        if target.startswith(prefix):
            target = target[len(prefix):]
    target = target.strip().strip("'\"")
    if not target or target.startswith("."):
        return set()

    low = target.lower()
    if low.startswith(_GO_PKG_REF_PREFIX):
        return {"go:" + low[len(_GO_PKG_REF_PREFIX):]}
    tokens: set[str] = {low}
    if low.startswith("ref_"):
        stripped_ref = low[4:]
        if stripped_ref:
            tokens.add(stripped_ref)
    if "/" in low:
        parts = [p for p in low.split("/") if p]
        if parts:
            if parts[0].startswith("@") and len(parts) >= 2:
                tokens.add(f"{parts[0]}/{parts[1]}")
            else:
                tokens.add(parts[0])
                if len(parts) >= 3:
                    tokens.add("/".join(parts[:3]))
                if parts[0].endswith(".dart") and len(parts) == 1:
                    tokens.add(parts[0].removesuffix(".dart"))
    if "." in low:
        first_dot = low.split(".", 1)[0]
        tokens.add(first_dot)
    for tok in list(tokens):
        if "/" not in tok and "." not in tok and "_" in tok:
            head_under = tok.split("_", 1)[0]
            if len(head_under) >= 3:
                tokens.add(head_under)
    extra = set()
    for tok in tokens:
        extra.add(tok.replace("_", "-"))
        extra.add(tok.replace("-", "_"))
        slug = re.sub(r"[^a-z0-9]+", "_", tok).strip("_")
        if slug:
            extra.add(slug)
    tokens |= extra
    return tokens


def _package_candidate_tokens(name: str, ecosystem: str) -> set[str]:
    low = name.strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "_", low).strip("_")
    candidates: set[str] = {low, low.replace("_", "-"), low.replace("-", "_")}
    if slug:
        candidates.add(slug)
    for alias in _IMPORT_ALIASES.get(low, ()):
        candidates.add(alias.lower())
    if ":" in low:
        gid, aid = low.split(":", 1)
        candidates.add(gid)
        candidates.add(aid)
        candidates.add(aid.replace("-", "."))
    if ecosystem == "composer" and "/" in low:
        candidates.add(low.split("/", 1)[0])
    return candidates


def _collect_import_index(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
    *,
    workspace_pkg_dirs: dict[str, str] | None = None,
) -> tuple[dict[str, set[str]], int]:
    """Lập chỉ mục `{token_import -> set[rel_file]}` từ `tep`, `canh`, và `tham_chieu_chua_phan_giai`."""
    conn = store.conn
    allowed_files: dict[int, str] = {}
    for row in conn.execute("SELECT ma_tep, duong_dan_tuong_doi FROM tep"):
        rel = str(row["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        allowed_files[int(row["ma_tep"])] = rel

    by_token: dict[str, set[str]] = defaultdict(set)

    ref_rows = conn.execute(
        "SELECT t.ma_tep, r.ten_tham_chieu"
        " FROM tham_chieu_chua_phan_giai r"
        " JOIN nut n ON n.ma_nut = r.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE r.loai_tham_chieu = 'IMPORTS'"
    ).fetchall()
    for row in ref_rows:
        src_rel = allowed_files.get(int(row["ma_tep"]))
        if src_rel is None:
            continue
        for tok in _canonical_import_tokens(str(row["ten_tham_chieu"])):
            by_token[tok].add(src_rel)

    ws_dirs_sorted = sorted(
        ((d.rstrip("/") + "/", pkg_name) for d, pkg_name in (workspace_pkg_dirs or {}).items() if d),
        key=lambda kv: -len(kv[0]),
    )

    edge_rows = conn.execute(
        "SELECT ts.ma_tep AS src_tep, nd.nhan AS dst_label, nd.ten_day_du AS dst_qname, td.duong_dan_tuong_doi AS dst_file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'IMPORTS'"
    ).fetchall()
    for row in edge_rows:
        src_rel = allowed_files.get(int(row["src_tep"]))
        if src_rel is None:
            continue
        dst_file = str(row["dst_file"]) if row["dst_file"] is not None else None
        if dst_file == EXTERNAL_FILE or dst_file is None:
            for candidate in (row["dst_label"], row["dst_qname"]):
                if candidate:
                    for tok in _canonical_import_tokens(str(candidate)):
                        by_token[tok].add(src_rel)
        elif ws_dirs_sorted:
            for dir_prefix, pkg_name in ws_dirs_sorted:
                if dst_file.startswith(dir_prefix) and not src_rel.startswith(dir_prefix):
                    for tok in _canonical_import_tokens(pkg_name):
                        by_token[tok].add(src_rel)
                    break

    return by_token, len(allowed_files)


_RUST_SCAN_MAX_BYTES = 512 * 1024
_RUST_SCAN_MAX_FILES = 4000
_RUST_CRATE_IDENT_RE = re.compile(
    r"(?:\bextern\s+crate\s+(?P<ext>[A-Za-z_][A-Za-z0-9_]*)\s*;"
    r"|\buse\s+(?P<use_id>[A-Za-z_][A-Za-z0-9_]*)\s*(?:;|as\b)"
    r"|(?<![\w:])(?P<path>[A-Za-z_][A-Za-z0-9_]*)::)"
)


def _should_cancel(
    cancel_event: threading.Event | None,
    is_cancelled: Callable[[], bool] | None,
) -> bool:
    if cancel_event is not None and cancel_event.is_set():
        return True
    return bool(is_cancelled is not None and is_cancelled())


def _rust_crate_usage(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
    crate_names: set[str],
    *,
    cancel_event: threading.Event | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, set[str]]:
    """`{tên_crate -> tệp .rs dùng nó}` bằng quét 1 regex tuyến tính + tra cứu set O(1)."""
    idents = {name.lower().replace("-", "_"): name.lower() for name in crate_names if name}
    if not idents:
        return {}
    usage: dict[str, set[str]] = defaultdict(set)
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi LIKE '%.rs' ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for row in rows[:_RUST_SCAN_MAX_FILES]:
        if _should_cancel(cancel_event, is_cancelled):
            break
        rel = str(row["duong_dan_tuong_doi"])
        if "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=_RUST_SCAN_MAX_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        for m in _RUST_CRATE_IDENT_RE.finditer(text):
            ident = m.group("ext") or m.group("use_id") or m.group("path")
            if ident and ident in idents:
                usage[idents[ident]].add(rel)
    return usage


_JVM_IMPORT_RE = re.compile(r"^\s*import\s+(?:static\s+)?(?:_root_\.)?([A-Za-z_][\w.]*)", re.MULTILINE)


def _jvm_group_usage(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
    groups: set[str],
    *,
    cancel_event: threading.Event | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, set[str]]:
    """`{groupId -> tệp .java/.kt/.kts/.scala import gói dưới groupId đó}`."""
    norm = {g: g.replace("-", ".").replace("_", ".") for g in groups if g.count(".") >= 1}
    if not norm:
        return {}
    usage: dict[str, set[str]] = defaultdict(set)
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi LIKE '%.java' "
        "OR duong_dan_tuong_doi LIKE '%.kt' OR duong_dan_tuong_doi LIKE '%.kts' "
        "OR duong_dan_tuong_doi LIKE '%.scala' ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for row in rows[:_RUST_SCAN_MAX_FILES]:
        if _should_cancel(cancel_event, is_cancelled):
            break
        rel = str(row["duong_dan_tuong_doi"])
        if "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=_RUST_SCAN_MAX_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        for m in _JVM_IMPORT_RE.finditer(text):
            target = m.group(1).lower()
            for group, prefix in norm.items():
                if target == prefix or target.startswith(prefix + "."):
                    usage[group].add(rel)
    return usage


def _match_importing_files(
    name: str,
    ecosystem: str,
    import_index: dict[str, set[str]],
) -> list[str]:
    low = name.strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "_", low).strip("_")
    candidates = _package_candidate_tokens(name, ecosystem)

    matched: set[str] = set()
    for cand in candidates:
        matched |= import_index.get(cand, set())
    if ecosystem == "go" and slug:
        exact = "go:" + slug
        for key, files in import_index.items():
            if key == exact or key.startswith(exact + "_"):
                matched |= files
    return sorted(matched)


def _compute_radar_ring(
    dep: ManifestDependency,
    *,
    category: str,
    import_count: int,
    unused_declared: bool,
    usage_tracked: bool = True,
) -> tuple[str, str]:
    low = dep.name.strip().lower()
    if low in _DEPRECATED_PACKAGES:
        return "Hold", "Deprecated or legacy package"
    ver_check = dep.resolved_version or dep.version
    if ver_check and _EXPERIMENTAL_VER_RE.search(ver_check) and import_count <= 1:
        return "Assess", "Experimental or pre-release version"
    if unused_declared:
        return "Assess", "Declared runtime dependency with 0 imports"
    if import_count >= 2:
        return "Adopt", f"Actively imported across {import_count} files"
    if dep.is_dev and low in _ESTABLISHED_DEV_TOOLS:
        return "Adopt", "Established development/testing tool"
    if import_count == 1:
        return "Trial", "Imported in 1 file"
    if dep.is_dev or category in ("test", "build_cli"):
        return "Trial", "Tooling or dev dependency"
    if not usage_tracked:
        return "Trial", "Autoloaded by the package manager (Bundler/Composer); usage not traceable"
    return "Trial", "Lightly used runtime dependency"


def _extract_manifest_metadata(
    root: Path,
    scan: ManifestScanResult,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, str | None], dict[tuple[str, str], str], list[str]]:
    """Đọc metadata workspace, dependency_kind (peer/optional/gradle capabilities) và wheel tag (có trần)."""
    workspaces: dict[str, str | None] = {}
    dep_kinds: dict[tuple[str, str], str] = {}
    wheel_tags: list[str] = []

    for m in scan.manifests:
        if keep_file is not None and not keep_file(m.path):
            continue
        parent = posixpath.dirname(m.path)
        ws_label = m.name or (parent if parent else None)
        if not parent and len(scan.manifests) == 1 and not m.is_monorepo:
            ws_label = None
        workspaces[m.path] = ws_label
        try:
            _, text = read_contained_text(root, m.path, max_bytes=_MAX_MANIFEST_SCAN_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        if m.kind == "package.json":
            try:
                data = json.loads(text)
            except ValueError:
                continue
            if isinstance(data, dict):
                for sec, kind_name in (("peerDependencies", "peer"), ("optionalDependencies", "optional")):
                    block = data.get(sec)
                    if isinstance(block, dict):
                        for pkg_name in block:
                            dep_kinds[(m.path, str(pkg_name).strip().lower())] = kind_name
        elif m.ecosystem == "gradle":
            for cap_hits, cap_m in enumerate(_GRADLE_CAP_RE.finditer(text), start=1):
                if cap_hits > _MAX_GRADLE_CAP_LINES:
                    break
                dep_kinds[(m.path, cap_m.group(1).strip().lower())] = "capability"
        elif m.ecosystem == "pypi":
            for wm in _WHEEL_TAG_RE.finditer(text):
                tag = f"{wm.group(2)}-{wm.group(3)}-{wm.group(4)}"
                if tag not in wheel_tags:
                    wheel_tags.append(tag)

    return workspaces, dep_kinds, wheel_tags


def _collect_lockfile_packages(
    root: Path,
    scan: ManifestScanResult,
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    """Thu thập danh sách gói từ lockfile (npm/pnpm, uv/poetry, Cargo.lock) để phát hiện `lockfile_only`."""
    entries: list[dict[str, Any]] = []
    for lock_rel in scan.lockfiles:
        if keep_file is not None and not keep_file(lock_rel):
            continue
        try:
            _, text = read_contained_text(root, lock_rel, max_bytes=_MAX_LOCK_SCAN_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        base = posixpath.basename(lock_rel).lower()
        if base == "package-lock.json":
            try:
                data = json.loads(text)
            except ValueError:
                continue
            pkgs = data.get("packages") if isinstance(data, dict) else None
            if isinstance(pkgs, dict):
                for pkg_path, meta in pkgs.items():
                    if not isinstance(meta, dict) or "node_modules/" not in pkg_path:
                        continue
                    name = pkg_path.rsplit("node_modules/", 1)[-1]
                    entries.append({
                        "name": name,
                        "ecosystem": "npm",
                        "version": str(meta.get("version") or "").strip() or None,
                        "lockfile": lock_rel,
                    })
        elif base in ("uv.lock", "poetry.lock", "cargo.lock"):
            eco = "cargo" if base == "cargo.lock" else "pypi"
            try:
                data = tomllib.loads(text)
            except tomllib.TOMLDecodeError:
                continue
            pkgs = data.get("package") if isinstance(data, dict) else None
            if isinstance(pkgs, list):
                for pkg in pkgs:
                    if not isinstance(pkg, dict) or not pkg.get("name"):
                        continue
                    src = str(pkg.get("source") or "")
                    if eco == "cargo" and src and "registry" not in src and "git+" not in src:
                        continue
                    entries.append({
                        "name": str(pkg["name"]),
                        "ecosystem": eco,
                        "version": str(pkg.get("version") or "").strip() or None,
                        "lockfile": lock_rel,
                    })
        elif base == "pnpm-lock.yaml":
            for m in re.finditer(r"^\s{2,4}['\"]?(@?[^@\s:'\"]+(?:/[^@\s:'\"]+)?)@([^('\":\s]+)", text, re.MULTILINE):
                entries.append({
                    "name": m.group(1),
                    "ecosystem": "npm",
                    "version": m.group(2),
                    "lockfile": lock_rel,
                })
    return entries


def _scan_source_usage_details(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    """Quét mã nguồn (trong phạm vi `keep_file`) để tách direct import, re-export và dynamic import."""
    direct_sites: dict[str, list[dict[str, Any]]] = defaultdict(list)
    reexport_sites: dict[str, list[dict[str, Any]]] = defaultdict(list)
    dynamic_sites: dict[str, list[dict[str, Any]]] = defaultdict(list)
    dynamic_file_strings: list[tuple[str, int, set[str]]] = []
    local_importers: dict[str, set[str]] = defaultdict(set)

    conn = store.conn
    allowed_set: set[str] = set()
    rows = conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY duong_dan_tuong_doi").fetchall()
    for r in rows[:_RUST_SCAN_MAX_FILES]:
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel:
            continue
        if keep_file is not None and not keep_file(rel):
            continue
        allowed_set.add(rel)

    for r in conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS src, td.duong_dan_tuong_doi AS dst"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'IMPORTS' AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
    ).fetchall():
        src_f, dst_f = str(r["src"]), str(r["dst"])
        if src_f in allowed_set and dst_f in allowed_set:
            local_importers[dst_f].add(src_f)

    for rel in sorted(allowed_set):
        ext = posixpath.splitext(rel)[1].lower()
        if ext not in _JS_EXTS and ext not in _PY_EXTS:
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=_RUST_SCAN_MAX_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        lines = text.splitlines()
        file_has_dynamic_expr_line: int | None = None
        if ext in _JS_EXTS:
            _scan_js_file_usage(
                rel, lines, direct_sites, reexport_sites, dynamic_sites,
                lambda ln: None,
            )
            for idx, line in enumerate(lines, start=1):
                if _JS_DYNAMIC_CALL_RE.search(line) and file_has_dynamic_expr_line is None:
                    file_has_dynamic_expr_line = idx
        else:
            _scan_py_file_usage(rel, text, lines, direct_sites, reexport_sites, dynamic_sites)
            for idx, line in enumerate(lines, start=1):
                if _PY_DYNAMIC_CALL_RE.search(line) and file_has_dynamic_expr_line is None:
                    file_has_dynamic_expr_line = idx

        if file_has_dynamic_expr_line is not None:
            str_tokens = {m.group(1).lower() for m in _STR_LITERAL_RE.finditer(text)}
            dynamic_file_strings.append((rel, file_has_dynamic_expr_line, str_tokens))

    return {
        "direct_sites": direct_sites,
        "reexport_sites": reexport_sites,
        "dynamic_sites": dynamic_sites,
        "dynamic_file_strings": dynamic_file_strings,
        "local_importers": local_importers,
    }


_JS_MULTILINE_IMPORT_RE = re.compile(
    r"""(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]{0,600}?\bfrom\s+['"]([^'"]+)['"]"""
)
_PY_MULTI_IMPORT_RE = re.compile(r"""^\s*import\s+([^\n#;]+)""")


def _scan_js_multiline_imports(
    rel: str,
    lines: list[str],
    matched_lines: set[int],
    direct_sites: dict[str, list[dict[str, Any]]],
    reexport_sites: dict[str, list[dict[str, Any]]],
) -> None:
    full_text = "\n".join(lines)
    if "\n" not in full_text or ("import" not in full_text and "export" not in full_text):
        return
    for m_ml in _JS_MULTILINE_IMPORT_RE.finditer(full_text):
        spec = m_ml.group(1)
        if spec.startswith("."):
            continue
        start_line = full_text.count("\n", 0, m_ml.start()) + (2 if m_ml.group(0).startswith("\n") else 1)
        end_line = full_text.count("\n", 0, m_ml.end()) + 1
        if start_line in matched_lines or end_line in matched_lines:
            continue
        is_reexp = m_ml.group(0).lstrip().startswith("export")
        bucket = reexport_sites if is_reexp else direct_sites
        for tok in _canonical_import_tokens(spec):
            bucket[tok].append({"file": rel, "line": start_line, "symbol": spec, "via_reexport": is_reexp})


def _scan_js_file_usage(
    rel: str,
    lines: list[str],
    direct_sites: dict[str, list[dict[str, Any]]],
    reexport_sites: dict[str, list[dict[str, Any]]],
    dynamic_sites: dict[str, list[dict[str, Any]]],
    _: Callable[[int], None],
) -> None:
    imported_names: dict[str, tuple[str, int]] = {}
    exported_names: set[str] = set()
    matched_lines: set[int] = set()
    for lineno, line in enumerate(lines, start=1):
        if m_re := _JS_REEXPORT_RE.match(line):
            spec = m_re.group(1)
            matched_lines.add(lineno)
            for tok in _canonical_import_tokens(spec):
                reexport_sites[tok].append({"file": rel, "line": lineno, "symbol": spec, "via_reexport": True})
            continue
        if m_imp := _JS_IMPORT_RE.match(line):
            spec = m_imp.group(1)
            matched_lines.add(lineno)
            if not spec.startswith("."):
                for tok in _canonical_import_tokens(spec):
                    direct_sites[tok].append({"file": rel, "line": lineno, "symbol": spec, "via_reexport": False})
                if m_named := re.search(r"\{([^}]+)\}", line):
                    for item in m_named.group(1).split(","):
                        if ident := item.strip().split()[-1]:
                            imported_names[ident] = (spec, lineno)
        for m_req in _JS_REQUIRE_LITERAL_RE.finditer(line):
            spec = m_req.group(1)
            if not spec.startswith("."):
                for tok in _canonical_import_tokens(spec):
                    direct_sites[tok].append({"file": rel, "line": lineno, "symbol": spec, "via_reexport": False})
        for m_dyn in _JS_DYNAMIC_LIT_RE.finditer(line):
            spec = m_dyn.group(1)
            if not spec.startswith("."):
                for tok in _canonical_import_tokens(spec):
                    dynamic_sites[tok].append({"file": rel, "line": lineno, "symbol": spec, "via_reexport": False})
        if m_exp_local := re.match(r"^\s*export\s*\{([^}]+)\}\s*;?\s*$", line):
            exported_names.update(item.strip().split()[0] for item in m_exp_local.group(1).split(","))

    _scan_js_multiline_imports(rel, lines, matched_lines, direct_sites, reexport_sites)

    for ident in exported_names & set(imported_names):
        spec, ln = imported_names[ident]
        for tok in _canonical_import_tokens(spec):
            reexport_sites[tok].append({"file": rel, "line": ln, "symbol": ident, "via_reexport": True})
            direct_sites[tok] = [s for s in direct_sites[tok] if not (s["file"] == rel and s["line"] == ln)]


def _scan_py_file_usage(
    rel: str,
    text: str,
    lines: list[str],
    direct_sites: dict[str, list[dict[str, Any]]],
    reexport_sites: dict[str, list[dict[str, Any]]],
    dynamic_sites: dict[str, list[dict[str, Any]]],
) -> None:
    all_names: set[str] = set()
    m_all = re.search(r"__all__\s*=\s*[\[\(]([^\]\)]+)[\]\)]", text)
    if m_all:
        all_names = {m.group(1) for m in _STR_LITERAL_RE.finditer(m_all.group(1))}
    is_init = posixpath.basename(rel) == "__init__.py"

    for lineno, line in enumerate(lines, start=1):
        m_from = _PY_FROM_IMPORT_RE.match(line)
        if m_from:
            mod, syms_raw = m_from.group(1), m_from.group(2)
            sym_names = [s.strip().split(" as ")[-1].strip() for s in syms_raw.split(",") if s.strip()]
            explicit_reexport = " as " in syms_raw and any(
                part.split(" as ")[0].strip() == part.split(" as ")[1].strip()
                for part in syms_raw.split(",") if " as " in part
            )
            is_reexp = is_init or explicit_reexport or bool(all_names & set(sym_names))
            target_bucket = reexport_sites if is_reexp else direct_sites
            for tok in _canonical_import_tokens(mod):
                target_bucket[tok].append({"file": rel, "line": lineno, "symbol": mod, "via_reexport": is_reexp})
            continue
        m_multi = _PY_MULTI_IMPORT_RE.match(line)
        if m_multi:
            for part in m_multi.group(1).split(","):
                mod = part.strip().split(" as ", 1)[0].strip()
                if mod and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", mod):
                    for tok in _canonical_import_tokens(mod):
                        direct_sites[tok].append({"file": rel, "line": lineno, "symbol": mod, "via_reexport": False})
        for m_dyn in _PY_DYNAMIC_LIT_RE.finditer(line):
            mod = m_dyn.group(1)
            for tok in _canonical_import_tokens(mod):
                dynamic_sites[tok].append({"file": rel, "line": lineno, "symbol": mod, "via_reexport": False})


def _dedup_sites(sites: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[tuple[str, int, str | None, bool]] = set()
    out: list[dict[str, Any]] = []
    for s in sites:
        key = (str(s["file"]), int(s["line"]), s.get("symbol"), bool(s.get("via_reexport")))
        if key not in seen:
            seen.add(key)
            out.append(s)
    out.sort(key=lambda x: (x["file"], x["line"]))
    return out


def _classify_pkg_usage(
    name: str,
    ecosystem: str,
    importing_files: list[str],
    source_usage: dict[str, Any],
    *,
    is_lockfile_only: bool = False,
) -> tuple[str, list[dict[str, Any]], list[list[str]], str | None]:
    cands = _package_candidate_tokens(name, ecosystem)
    direct: list[dict[str, Any]] = []
    reexp: list[dict[str, Any]] = []
    dyn: list[dict[str, Any]] = []

    for tok in cands:
        direct.extend(source_usage["direct_sites"].get(tok, ()))
        reexp.extend(source_usage["reexport_sites"].get(tok, ()))
        dyn.extend(source_usage["dynamic_sites"].get(tok, ()))

    # Bổ sung ngữ cảnh chuỗi tên gói ở tệp dùng dynamic import(var)/import_module(var)
    for d_file, d_line, str_tokens in source_usage["dynamic_file_strings"]:
        if cands & str_tokens:
            dyn.append({"file": d_file, "line": d_line, "symbol": name, "via_reexport": False})

    direct_u = _dedup_sites(direct)
    reexp_u = _dedup_sites(reexp)
    dyn_u = _dedup_sites(dyn)

    if direct_u:
        return "direct_import", direct_u, [], None
    if reexp_u:
        chains: list[list[str]] = []
        local_imp = source_usage["local_importers"]
        sites_all = list(reexp_u)
        for rs in reexp_u:
            barrel = rs["file"]
            consumers = sorted(local_imp.get(barrel, set()))
            if consumers:
                for c in consumers:
                    chains.append([c, barrel, name])
                    sites_all.append({"file": c, "line": 1, "symbol": barrel, "via_reexport": True})
            else:
                chains.append([barrel, name])
        return "re_export", _dedup_sites(sites_all), chains, None
    if dyn_u:
        return "dynamic_import", dyn_u, [], None
    if importing_files:
        sites = [{"file": f, "line": 1, "symbol": name, "via_reexport": False} for f in importing_files]
        return "direct_import", sites, [], None
    if is_lockfile_only:
        return (
            "lockfile_only",
            [],
            [],
            "Present only in lockfile; insufficient static evidence to conclude unused or recommend removal.",
        )
    return (
        "unknown",
        [],
        [],
        "No static import observed; cannot safely recommend removal without runtime or CLI evidence.",
    )


def _build_deprecation_notice(
    store: GraphStore,
    dep: ManifestDependency,
    import_sites: list[dict[str, Any]],
    lockfile_path: str | None,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any] | None:
    low = dep.name.strip().lower()
    info = _DEPRECATED_INFO.get(low)
    if info is None:
        return None
    # G027 Bước 02: Chỉ gắn cảnh báo deprecated nếu có nguồn phiên bản.
    cur_ver = (dep.resolved_version or dep.version or "").strip()
    if not cur_ver:
        return None
    version_source = dep.manifest_file if dep.version.strip() else (lockfile_path or dep.manifest_file)
    reason, hint, api_hint = info

    file_nodes: dict[str, str] = {}
    for row in store.conn.execute(
        "SELECT n.id_nut, t.duong_dan_tuong_doi AS rel"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = 'file'"
    ).fetchall():
        rel = str(row["rel"])
        if keep_file is None or keep_file(rel):
            file_nodes[rel] = str(row["id_nut"])

    callers: list[dict[str, Any]] = []
    seen_callers: set[tuple[str, int | None]] = set()
    for site in import_sites:
        f = str(site["file"])
        ln = int(site["line"]) if site.get("line") else None
        if (f, ln) in seen_callers:
            continue
        seen_callers.add((f, ln))
        callers.append({
            "node_id": file_nodes.get(f),
            "file": f,
            "line": ln,
        })

    return {
        "package_name": dep.name,
        "ecosystem": dep.ecosystem,
        "current_version": cur_ver,
        "deprecated_api": api_hint,
        "reason": reason,
        "migration_hint": hint,
        "version_source": version_source,
        "affected_callers": callers,
    }


def _parse_stack_sections(sections: list[str] | str | None) -> list[str]:
    if sections is None:
        return []
    if isinstance(sections, str):
        items = [p.strip().lower() for p in sections.split(",") if p.strip()]
    else:
        items = [str(p).strip().lower() for p in sections if str(p).strip()]
    invalid = [p for p in items if p not in _STACK_SECTIONS]
    if invalid:
        raise ValueError(f"Mục tech_stack không hợp lệ: {', '.join(invalid)}")
    return list(dict.fromkeys(items))


def _append_lockfile_only_usage(
    root_path: Path,
    scan: ManifestScanResult,
    keep_file: Callable[[str], bool] | None,
    declared_keys: set[tuple[str, str]],
    import_index: dict[str, set[str]],
    source_usage: dict[str, Any],
    usage_details: list[dict[str, Any]],
) -> None:
    seen_lock_only: set[tuple[str, str]] = set(declared_keys)
    for lock_pkg in _collect_lockfile_packages(root_path, scan, keep_file):
        if len(usage_details) >= _MAX_USAGE_PACKAGES:
            break
        lkey = (lock_pkg["ecosystem"], lock_pkg["name"].strip().lower())
        if lkey in seen_lock_only:
            continue
        seen_lock_only.add(lkey)
        imp_files = _match_importing_files(lock_pkg["name"], lock_pkg["ecosystem"], import_index)
        usage_kind, sites, chains, note = _classify_pkg_usage(
            lock_pkg["name"], lock_pkg["ecosystem"], imp_files, source_usage, is_lockfile_only=True
        )
        usage_details.append({
            "name": lock_pkg["name"],
            "ecosystem": lock_pkg["ecosystem"],
            "workspace": None,
            "version": lock_pkg["version"],
            "dependency_kind": "transitive",
            "usage_kind": usage_kind,
            "import_sites": sites,
            "reexport_chains": chains,
            "lockfile_only_note": note,
            "deprecations": [],
        })


def _deduplicate_dependencies(deps: Iterable[ManifestDependency]) -> list[tuple[ManifestDependency, list[str]]]:
    """Gộp các phụ thuộc trùng `(ecosystem, name)` trên nhiều manifest để không nhân đôi đếm/radar."""
    merged: dict[tuple[str, str], tuple[ManifestDependency, list[str]]] = {}
    order: list[tuple[str, str]] = []
    for dep in deps:
        key = (dep.ecosystem, dep.name.strip().lower())
        if key not in merged:
            merged[key] = (dep, [dep.manifest_file])
            order.append(key)
            continue
        cur, mfiles = merged[key]
        if dep.manifest_file not in mfiles:
            mfiles.append(dep.manifest_file)
        # Ưu tiên bản runtime (không phải dev), bản ở manifest nông hơn, hoặc bản có version/resolved/license đầy đủ hơn
        cur_depth = cur.manifest_file.count("/")
        dep_depth = dep.manifest_file.count("/")
        better_primary = (
            (cur.is_dev and not dep.is_dev)
            or (cur.is_dev == dep.is_dev and dep_depth < cur_depth)
        )
        primary = dep if better_primary else cur
        fallback = cur if better_primary else dep
        combined = ManifestDependency(
            name=primary.name,
            version=primary.version or fallback.version,
            ecosystem=primary.ecosystem,
            manifest_file=primary.manifest_file,
            is_dev=cur.is_dev and dep.is_dev,
            resolved_version=primary.resolved_version or fallback.resolved_version,
            license=primary.license or fallback.license,
        )
        merged[key] = (combined, mfiles)
    return [merged[k] for k in order]


def build_tech_stack(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
    sections: list[str] | str | None = None,
    cancel_event: threading.Event | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Tổng hợp Tech Stack, phân loại, số tệp import thực tế, unused và Tech Radar."""
    del lang  # reserved for localized narrative expansion
    req_sections = _parse_stack_sections(sections)
    want_usage = "usage" in req_sections
    want_deprecations = "deprecations" in req_sections
    want_release_manifest = "release_manifest" in req_sections

    root_path = Path(root)
    scan = scan_manifests(root_path, keep_file=keep_file)
    workspace_pkg_dirs = {
        posixpath.dirname(m.path): m.name
        for m in scan.manifests
        if m.name and posixpath.dirname(m.path)
    }
    import_index, indexed_files_count = _collect_import_index(
        store, keep_file, workspace_pkg_dirs=workspace_pkg_dirs
    )

    deps_out: list[dict[str, Any]] = []
    categories_breakdown: Counter[str] = Counter()
    radar: dict[str, list[dict[str, Any]]] = {ring: [] for ring in RADAR_RINGS}
    unused_count = 0
    runtime_deps = 0
    dev_deps = 0

    deduped_deps = _deduplicate_dependencies(scan.dependencies)

    cargo_names = {d.name for d, _ in deduped_deps if d.ecosystem == "cargo"}
    rust_usage = (
        _rust_crate_usage(
            store, root_path, keep_file, cargo_names,
            cancel_event=cancel_event, is_cancelled=is_cancelled,
        )
        if cargo_names
        else {}
    )
    jvm_groups = {
        d.name.lower().split(":", 1)[0]
        for d, _ in deduped_deps
        if d.ecosystem in ("maven", "gradle") and ":" in d.name
    }
    jvm_usage = (
        _jvm_group_usage(
            store, root_path, keep_file, jvm_groups,
            cancel_event=cancel_event, is_cancelled=is_cancelled,
        )
        if jvm_groups
        else {}
    )

    source_usage = _scan_source_usage_details(store, root_path, keep_file) if (want_usage or want_deprecations) else None
    workspaces, dep_kinds, _ = _extract_manifest_metadata(root_path, scan, keep_file) if (want_usage or want_deprecations) else ({}, {}, [])
    manifest_lock_map = {m.path: m.lockfile for m in scan.manifests}

    usage_details: list[dict[str, Any]] = []
    deprecations_out: list[dict[str, Any]] = []
    declared_keys: set[tuple[str, str]] = set()

    for dep, manifest_files in deduped_deps:
        category = categorize_package(dep.name, is_dev=dep.is_dev)
        importing_files = _match_importing_files(dep.name, dep.ecosystem, import_index)
        if dep.ecosystem == "cargo":
            importing_files = sorted(set(importing_files) | rust_usage.get(dep.name.lower(), set()))
        elif dep.ecosystem in ("maven", "gradle") and ":" in dep.name:
            group_files = jvm_usage.get(dep.name.lower().split(":", 1)[0], set())
            importing_files = sorted(set(importing_files) | group_files)
        import_count = len(importing_files)
        tooling_exempt = _is_implicit_or_tooling(dep.name, category, dep.is_dev)
        usage_tracked = dep.ecosystem not in _USAGE_UNTRACKED_ECOSYSTEMS or import_count > 0
        unused_declared = (
            indexed_files_count > 0
            and usage_tracked
            and not tooling_exempt
            and import_count == 0
        )
        ring, reason = _compute_radar_ring(
            dep,
            category=category,
            import_count=import_count,
            unused_declared=unused_declared,
            usage_tracked=usage_tracked,
        )

        if dep.is_dev:
            dev_deps += 1
        else:
            runtime_deps += 1
        if unused_declared:
            unused_count += 1
        categories_breakdown[category] += 1
        declared_keys.add((dep.ecosystem, dep.name.strip().lower()))

        item: dict[str, Any] = {
            "name": dep.name,
            "version": dep.version,
            "resolved_version": dep.resolved_version,
            "license": dep.license,
            "ecosystem": dep.ecosystem,
            "manifest_file": dep.manifest_file,
            "manifest_files": manifest_files,
            "is_dev": dep.is_dev,
            "category": category,
            "import_files_count": import_count,
            "importing_files": importing_files[:20],
            "unused_declared": unused_declared,
            "usage_tracked": usage_tracked,
            "radar_ring": ring,
        }

        if source_usage is not None:
            usage_kind, sites, chains, note = _classify_pkg_usage(
                dep.name, dep.ecosystem, importing_files, source_usage, is_lockfile_only=False
            )
            dep_notices: list[dict[str, Any]] = []
            if want_deprecations:
                notice = _build_deprecation_notice(
                    store, dep, sites, manifest_lock_map.get(dep.manifest_file), keep_file
                )
                if notice is not None:
                    dep_notices.append(notice)
                    deprecations_out.append(notice)
            if want_usage:
                ws = workspaces.get(dep.manifest_file)
                dk = "dev" if dep.is_dev else dep_kinds.get((dep.manifest_file, dep.name.strip().lower()), "runtime")
                item["usage_kind"] = usage_kind
                item["workspace"] = ws
                item["reexported_from"] = [c[0] for c in chains]
                usage_details.append({
                    "name": dep.name,
                    "ecosystem": dep.ecosystem,
                    "workspace": ws,
                    "version": dep.resolved_version or dep.version or None,
                    "dependency_kind": dk,
                    "usage_kind": usage_kind,
                    "import_sites": sites,
                    "reexport_chains": chains,
                    "lockfile_only_note": note,
                    "deprecations": dep_notices,
                })
            if want_deprecations:
                item["deprecations"] = dep_notices

        deps_out.append(item)
        radar[ring].append({
            "name": dep.name,
            "ecosystem": dep.ecosystem,
            "category": category,
            "version": dep.version,
            "resolved_version": dep.resolved_version,
            "import_files_count": import_count,
            "reason": reason,
        })

    if want_usage and source_usage is not None:
        _append_lockfile_only_usage(
            root_path, scan, keep_file, declared_keys, import_index, source_usage, usage_details
        )

    deps_out.sort(key=lambda d: (d["is_dev"], -d["import_files_count"], d["ecosystem"], d["name"].lower()))

    evidence: list[dict[str, Any]] = []
    for m in scan.manifests[:4]:
        evidence.append({
            "file": m.path,
            "line": 1,
            "label": f"{m.kind} ({m.ecosystem})",
        })
    for d in deps_out:
        if len(evidence) >= _MAX_EVIDENCE:
            break
        if d["importing_files"]:
            evidence.append({
                "file": d["importing_files"][0],
                "line": 1,
                "label": f"imports {d['name']}",
            })

    result: dict[str, Any] = {
        "manifests": [m.to_dict() for m in scan.manifests],
        "dependencies": deps_out,
        "categories_breakdown": dict(sorted(categories_breakdown.items())),
        "radar": radar,
        "stats": {
            "total_deps": len(deps_out),
            "runtime_deps": runtime_deps,
            "dev_deps": dev_deps,
            "unused_count": unused_count,
            "manifests_count": len(scan.manifests),
            "ecosystems": list(scan.ecosystems),
        },
        "confidence": "EXTRACTED" if scan.manifests else "INFERRED",
        "evidence": evidence,
    }
    if want_usage:
        result["usage_details"] = usage_details
    if want_deprecations:
        result["deprecations"] = deprecations_out
    if want_release_manifest:
        result["release_manifest"] = inspect_release_manifests(
            root_path,
            store=store,
            keep_file=keep_file,
            cancel_event=cancel_event,
            is_cancelled=is_cancelled,
        )
    return result
