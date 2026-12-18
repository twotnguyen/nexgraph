"""Phân tích Tech Stack & Phụ thuộc từ manifest/lockfile và đồ thị nhập khẩu SQLite (100% offline)."""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.sources.manifests import ManifestDependency, scan_manifests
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

_CATEGORY_PACKAGES: dict[str, frozenset[str]] = {
    "web": frozenset({
        "express", "fastify", "hono", "koa", "@nestjs/core", "@nestjs/common", "@nestjs/platform-express",
        "@nestjs/platform-fastify", "next", "nuxt", "fastapi", "starlette", "uvicorn", "gunicorn",
        "django", "djangorestframework", "flask", "aiohttp", "sanic", "tornado", "litestar",
        "axios", "got", "node-fetch", "undici", "httpx", "requests", "urllib3",
        "github.com/gin-gonic/gin", "github.com/gofiber/fiber", "github.com/labstack/echo",
        "github.com/go-chi/chi", "axum", "actix-web", "rocket", "warp", "reqwest",
        "laravel/framework", "symfony/http-foundation", "rails", "sinatra", "puma", "vapor",
        "dio", "http", "shelf", "retrofit", "okhttp",
    }),
    "orm_db": frozenset({
        "prisma", "@prisma/client", "typeorm", "drizzle-orm", "drizzle-kit", "sequelize",
        "mongoose", "knex", "pg", "mysql2", "sqlite3", "better-sqlite3", "ioredis", "redis",
        "sqlalchemy", "alembic", "sqlmodel", "tortoise-orm", "peewee", "psycopg", "psycopg2",
        "psycopg2-binary", "asyncpg", "pymongo", "motor", "beanie",
        "gorm.io/gorm", "diesel", "sqlx", "sea-orm", "sqflite", "drift", "hive", "isar",
        "microsoft.entityframeworkcore", "dapper", "npgsql", "activerecord",
    }),
    "ui": frozenset({
        "react", "react-dom", "react-router", "react-router-dom", "vue", "vue-router",
        "svelte", "@sveltejs/kit", "@angular/core", "solid-js", "preact", "electron",
        "@tauri-apps/api", "tailwindcss", "lucide-react", "@radix-ui/react-dialog",
        "@mui/material", "antd", "chakra-ui", "shadcn-ui", "flutter", "cupertino_icons",
        "go_router", "flutter_svg", "cached_network_image", "jinja2", "markupsafe",
    }),
    "state": frozenset({
        "redux", "@reduxjs/toolkit", "react-redux", "zustand", "mobx", "mobx-react",
        "recoil", "jotai", "valtio", "pinia", "vuex", "xstate", "@tanstack/react-query",
        "swr", "bloc", "flutter_bloc", "riverpod", "flutter_riverpod", "hooks_riverpod",
        "provider", "get", "mobx_codegen",
    }),
    "test": frozenset({
        "jest", "vitest", "mocha", "chai", "supertest", "playwright", "@playwright/test",
        "cypress", "@testing-library/react", "@testing-library/jest-dom", "pytest", "pytest-cov",
        "pytest-xdist", "pytest-asyncio", "unittest2", "hypothesis", "coverage", "tox",
        "flutter_test", "mocktail", "mockito", "bloc_test", "xunit", "nunit", "moq",
        "fluentassertions", "coverlet.collector", "microsoft.net.test.sdk",
        "github.com/stretchr/testify", "phpunit/phpunit", "rspec", "rspec-rails", "tokio-test",
    }),
    "build_cli": frozenset({
        "typescript", "ts-node", "tsx", "vite", "webpack", "rollup", "esbuild", "parcel",
        "turbo", "tsup", "swc", "@swc/core", "babel", "@babel/core", "eslint", "prettier",
        "stylelint", "ruff", "mypy", "pyright", "black", "isort", "flake8", "hatchling",
        "setuptools", "poetry-core", "build", "pyinstaller", "commander", "yargs", "chalk",
        "click", "typer", "rich", "argparse", "cobra", "clap", "flutter_lints", "build_runner",
        "nodemon", "concurrently", "cross-env", "rimraf",
    }),
    "security_auth": frozenset({
        "jsonwebtoken", "jose", "passport", "passport-jwt", "bcrypt", "bcryptjs", "argon2",
        "helmet", "cors", "csurf", "express-rate-limit", "@nestjs/jwt", "@nestjs/passport",
        "pyjwt", "python-jose", "passlib", "cryptography", "authlib", "itsdangerous",
        "oauthlib", "pyotp", "keycloak", "next-auth", "lucia", "clerk", "firebase-auth",
        "devise", "tymon/jwt-auth", "sanctum",
    }),
    "ai_ml": frozenset({
        "openai", "@anthropic-ai/sdk", "anthropic", "langchain", "@langchain/core", "llamaindex",
        "transformers", "torch", "pytorch", "tensorflow", "keras", "scikit-learn", "numpy",
        "pandas", "scipy", "xgboost", "lightgbm", "chromadb", "pinecone", "qdrant-client",
        "tiktoken", "sentence-transformers", "ollama", "google-generativeai", "@google/genai",
        "faster-whisper", "rapidfuzz", "jieba", "mcp", "@modelcontextprotocol/sdk", "fastmcp",
    }),
    "observability": frozenset({
        "@opentelemetry/api", "@opentelemetry/sdk-node", "opentelemetry-api", "opentelemetry-sdk",
        "prom-client", "prometheus-client", "winston", "pino", "morgan", "loguru", "structlog",
        "@sentry/node", "@sentry/react", "sentry-sdk", "datadog", "ddtrace", "newrelic",
        "elastic-apm", "bunyan",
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
    "google-generativeai": ("google.generativeai", "google"),
    "djangorestframework": ("rest_framework",),
    "@nestjs/core": ("@nestjs/core",),
    "@nestjs/common": ("@nestjs/common",),
}

_DEPRECATED_PACKAGES = frozenset({
    "moment", "request", "request-promise", "tslint", "node-sass", "enzyme",
    "protractor", "bower", "babel-eslint", "nose", "optparse", "mock",
})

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


def categorize_package(name: str, *, is_dev: bool = False) -> str:
    """Phân loại thư viện vào đúng 10 nhóm chuẩn."""
    low = name.strip().lower()
    if low.startswith(("@types/", "types-")):
        return "build_cli"

    for cat, pkg_set in _CATEGORY_PACKAGES.items():
        if low in pkg_set:
            return cat

    # Khớp theo mẫu tên phổ biến
    if any(tok in low for tok in ("opentelemetry", "sentry", "prometheus", "winston", "pino", "loguru", "structlog")):
        return "observability"
    if any(tok in low for tok in ("auth", "jwt", "oauth", "bcrypt", "argon2", "passport", "crypto", "security")):
        return "security_auth"
    if any(tok in low for tok in ("prisma", "typeorm", "sequelize", "mongoose", "sqlalchemy", "gorm", "efcore", "entityframework", "drizzle", "sqlite", "postgres", "redis")):
        return "orm_db"
    if any(tok in low for tok in ("openai", "anthropic", "langchain", "llama", "torch", "tensor", "whisper", "huggingface", "rag", "vector")):
        return "ai_ml"
    if any(tok in low for tok in ("redux", "zustand", "riverpod", "bloc", "pinia", "vuex", "jotai", "recoil", "mobx")):
        return "state"
    if any(tok in low for tok in ("pytest", "vitest", "jest", "junit", "xunit", "nunit", "rspec", "phpunit", "playwright", "cypress", "testing-library", "testify")):
        return "test"
    if any(tok in low for tok in ("eslint", "prettier", "webpack", "vite", "babel", "rollup", "esbuild", "ruff", "mypy", "gradle", "maven", "build_runner", "lint")):
        return "build_cli"
    if any(tok in low for tok in ("react", "vue", "svelte", "angular", "flutter", "tailwind", "radix", "mui", "antd", "ui")):
        return "ui"
    if any(tok in low for tok in ("express", "fastapi", "nestjs", "django", "flask", "spring-boot-starter-web", "ktor", "axum", "actix", "gin-gonic", "fiber", "laravel", "rails", "vapor", "http")):
        return "web"

    return "test" if is_dev and "test" in low else "other"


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
        # Extractor Go lưu import dạng slug `go_pkg_github_com_gin_gonic_gin`.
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
    # Chuẩn hoá '-' <-> '_' (Rust / Python) và dạng slug của extractor (`@scope/pkg` -> `scope_pkg`)
    extra = set()
    for tok in tokens:
        extra.add(tok.replace("_", "-"))
        extra.add(tok.replace("-", "_"))
        slug = re.sub(r"[^a-z0-9]+", "_", tok).strip("_")
        if slug:
            extra.add(slug)
    tokens |= extra
    return tokens


def _collect_import_index(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, set[str]], int]:
    """Lập chỉ mục `{token_import -> set[rel_file]}` từ `tep`, `canh`, và `tham_chieu_chua_phan_giai`."""
    conn = store.conn
    allowed_files: dict[int, str] = {}
    for row in conn.execute("SELECT ma_tep, duong_dan_tuong_doi FROM tep"):
        rel = str(row["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or (keep_file is not None and not keep_file(rel)):
            continue
        allowed_files[int(row["ma_tep"])] = rel

    by_token: dict[str, set[str]] = defaultdict(set)

    # 1. Tham chiếu IMPORTS chưa phân giải (hầu hết import thư viện ngoài từ extractor/parser)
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

    # 2. Cạnh IMPORTS trong `canh` trỏ tới EXTERNAL_FILE (hoặc nút module ngoài)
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
        if row["dst_file"] == EXTERNAL_FILE or row["dst_file"] is None:
            for candidate in (row["dst_label"], row["dst_qname"]):
                if candidate:
                    for tok in _canonical_import_tokens(str(candidate)):
                        by_token[tok].add(src_rel)

    return by_token, len(allowed_files)


_RUST_SCAN_MAX_BYTES = 512 * 1024
_RUST_SCAN_MAX_FILES = 4000


def _rust_crate_usage(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
    crate_names: set[str],
) -> dict[str, set[str]]:
    """`{tên_crate -> tệp .rs dùng nó}` bằng cách quét đường dẫn `crate::…` / `extern crate` trong mã.

    Extractor Rust chỉ giữ đoạn cuối của `use a::b::C` nên không đủ để biết crate nào được dùng.
    Trong mã Rust, crate ngoài luôn được gọi qua tên định danh (gạch ngang → gạch dưới).
    """
    idents = {name.lower().replace("-", "_"): name.lower() for name in crate_names if name}
    if not idents:
        return {}
    pattern = re.compile(
        r"(?:\bextern\s+crate\s+|(?<![\w:]))(" + "|".join(re.escape(i) for i in sorted(idents)) + r")(?:::|\s*;)"
    )
    usage: dict[str, set[str]] = defaultdict(set)
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi LIKE '%.rs' ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for row in rows[:_RUST_SCAN_MAX_FILES]:
        rel = str(row["duong_dan_tuong_doi"])
        if keep_file is not None and not keep_file(rel):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=_RUST_SCAN_MAX_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        for m in pattern.finditer(text):
            usage[idents[m.group(1)]].add(rel)
    return usage


_JVM_IMPORT_RE = re.compile(r"^\s*import\s+(?:static\s+)?([A-Za-z_][\w.]*)", re.MULTILINE)


def _jvm_group_usage(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
    groups: set[str],
) -> dict[str, set[str]]:
    """`{groupId -> tệp .java/.kt import gói dưới groupId đó}`.

    Extractor Java/Kotlin chỉ giữ đoạn cuối của `import org.x.Y`, còn Maven/Gradle khai báo theo `groupId:artifactId`;
    gói Java nằm dưới groupId (`org.springframework.boot:*` → `org.springframework.boot.…`) nên đếm theo tiền tố đó.
    """
    norm = {g: g.replace("-", ".").replace("_", ".") for g in groups if g.count(".") >= 1}
    if not norm:
        return {}
    usage: dict[str, set[str]] = defaultdict(set)
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi LIKE '%.java' "
        "OR duong_dan_tuong_doi LIKE '%.kt' OR duong_dan_tuong_doi LIKE '%.kts' ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for row in rows[:_RUST_SCAN_MAX_FILES]:
        rel = str(row["duong_dan_tuong_doi"])
        if keep_file is not None and not keep_file(rel):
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
    dep: ManifestDependency,
    import_index: dict[str, set[str]],
) -> list[str]:
    low = dep.name.strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "_", low).strip("_")
    candidates: set[str] = {low, low.replace("_", "-"), low.replace("-", "_")}
    if slug:
        candidates.add(slug)
    for alias in _IMPORT_ALIASES.get(low, ()):
        candidates.add(alias.lower())
    if ":" in low:  # Maven / Gradle group:artifact
        gid, aid = low.split(":", 1)
        candidates.add(gid)
        candidates.add(aid)
        candidates.add(aid.replace("-", "."))
    if dep.ecosystem == "composer" and "/" in low:
        candidates.add(low.split("/", 1)[0])

    matched: set[str] = set()
    for cand in candidates:
        matched |= import_index.get(cand, set())
    if dep.ecosystem == "go" and slug:
        # Module Go được import cả ở gói con (`golang.org/x/crypto` → `golang.org/x/crypto/bcrypt`).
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


def build_tech_stack(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Tổng hợp Tech Stack, phân loại, số tệp import thực tế, unused và Tech Radar."""
    del lang  # reserved for localized narrative expansion
    root_path = Path(root)
    scan = scan_manifests(root_path, keep_file=keep_file)
    import_index, indexed_files_count = _collect_import_index(store, keep_file)

    deps_out: list[dict[str, Any]] = []
    categories_breakdown: Counter[str] = Counter()
    radar: dict[str, list[dict[str, Any]]] = {ring: [] for ring in RADAR_RINGS}
    unused_count = 0
    runtime_deps = 0
    dev_deps = 0

    cargo_names = {d.name for d in scan.dependencies if d.ecosystem == "cargo"}
    rust_usage = _rust_crate_usage(store, root_path, keep_file, cargo_names) if cargo_names else {}
    jvm_groups = {
        d.name.lower().split(":", 1)[0] for d in scan.dependencies if d.ecosystem in ("maven", "gradle") and ":" in d.name
    }
    jvm_usage = _jvm_group_usage(store, root_path, keep_file, jvm_groups) if jvm_groups else {}

    for dep in scan.dependencies:
        category = categorize_package(dep.name, is_dev=dep.is_dev)
        importing_files = _match_importing_files(dep, import_index)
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

        item = {
            "name": dep.name,
            "version": dep.version,
            "resolved_version": dep.resolved_version,
            "license": dep.license,
            "ecosystem": dep.ecosystem,
            "manifest_file": dep.manifest_file,
            "is_dev": dep.is_dev,
            "category": category,
            "import_files_count": import_count,
            "importing_files": importing_files[:20],
            "unused_declared": unused_declared,
            "usage_tracked": usage_tracked,
            "radar_ring": ring,
        }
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

    return {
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
