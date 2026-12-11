"""Nhận diện mô hình kiến trúc mã nguồn từ đồ thị SQLite và manifest (tất định, <50ms).

Kết hợp 4 tín hiệu thực tế:
1. Cấu trúc thư mục (chuẩn hoá tiền tố nguồn, hỗ trợ TS/JS, Python, Dart, Go, Rust, C#, Java).
2. Hậu tố ký hiệu và `NodeKind` (`ROUTE`, `SCREEN`, `WIDGET`, `TABLE`).
3. Ma trận chiều phụ thuộc thực tế (`IMPORTS`, `CALLS`) giữa các tầng và phát hiện vi phạm chiều.
4. Manifest trong gốc dự án (đọc an toàn trong `root`, kiểm symlink, giới hạn <= 256 KB).

Module nằm ở tầng `analysis.arch` và tuyệt đối không import `analysis.query` để giữ 0 vòng phụ thuộc.
Chính sách lọc nguồn AI (`SourcePolicy`) được truyền vào qua callback `keep_file`.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import stat
import tomllib
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.builder import KEEP, MANY_LOOSE_FILES, MAX_BLOCKS
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_MANIFEST_BYTES = 256 * 1024
_MAX_SCAN_MANIFESTS = 16
_MAX_BLOCK_IDS_PER_LAYER = 60
_MAX_SAMPLE_PATHS = 5
_MAX_EVIDENCE = 6

_SKIP_MANIFEST_DIRS = frozenset({
    ".git", ".nexgraph", ".venv", "venv", "node_modules", "dist", "build",
    "out", "target", "__pycache__", ".dart_tool", ".mypy_cache", ".pytest_cache",
})
_DOC_OR_ASSET_LANGS = frozenset({
    "markdown", "docx", "pdf", "xlsx", "html", "media", "image", "external", "google_workspace",
})
_DOC_OR_ASSET_EXTS = frozenset({
    ".md", ".markdown", ".rst", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".svg", ".ico", ".pdf", ".docx", ".xlsx", ".mp3", ".mp4", ".wav",
})
_TEST_DIRS = frozenset({"test", "tests", "__tests__", "spec", "specs", "e2e", "integration_test"})
_TEST_FILE_RE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|dart|rb|rs)$|\.(test|spec)\.[^.]+$|Tests?\.(java|cs|kt|php)$)",
    re.IGNORECASE,
)
_FEATURE_SLICE_RE = re.compile(r"(?:^|/)(features|modules|domains|slices)/([^/]+)/", re.IGNORECASE)
_SEG_SPLIT_RE = re.compile(r"[._-]+")
_WORKSPACE_TOP_DIRS = frozenset({"packages", "apps", "crates", "libs", "services"})
_SOURCE_WRAPPERS = frozenset({"src", "lib", "app", "source"})

_ROLE_DIRS: dict[str, frozenset[str]] = {
    "presentation": frozenset({
        "presentation", "ui", "views", "view", "templates", "pages", "screens", "screen",
        "widgets", "widget", "components", "component", "renderer", "controllers", "controller",
        "routes", "route", "routers", "router", "api", "endpoints", "endpoint", "interfaces",
        "handlers", "handler", "http", "rest", "graphql", "grpc", "web", "cli", "cmd",
        "blueprints", "serializers", "serializer", "forms", "layouts", "middleware",
        "middlewares", "guards", "interceptors", "filters", "pipes", "webapi",
    }),
    "state": frozenset({
        "viewmodels", "viewmodel", "vm", "bloc", "blocs", "cubit", "cubits",
        "providers", "provider", "stores", "state", "states", "redux", "reducers",
        "actions", "notifiers", "mobx", "riverpod", "hooks", "composables",
        "presenters", "presenter", "signals", "atoms", "contexts",
    }),
    "application": frozenset({
        "application", "services", "service", "usecases", "use_cases", "usecase", "use_case",
        "interactors", "workflows", "workflow", "pipeline", "pipelines", "orchestration",
        "commands", "queries", "cqrs", "jobs", "workers", "tasks", "managers", "manager",
        "analysis", "indexing", "logic", "business", "bll", "internal",
    }),
    "domain": frozenset({
        "domain", "entities", "entity", "models", "model", "schemas", "schema", "core",
        "aggregates", "value_objects", "valueobjects", "ports", "contracts", "types",
        "dtos", "dto", "preload",
    }),
    "data": frozenset({
        "data", "repositories", "repository", "repos", "repo", "dal", "dao", "daos",
        "storage", "persistence", "db", "database", "databases", "prisma", "migrations",
        "migration", "seeds", "seeders", "sql", "drizzle", "typeorm", "sequelize",
        "sqlalchemy", "efcore", "datasources", "data_sources",
    }),
    "infrastructure": frozenset({
        "infrastructure", "infra", "adapters", "adapter", "gateways", "gateway",
        "external", "drivers", "platform", "clients", "integrations", "messaging",
        "queue", "cache", "telemetry", "deploy", "docker", "k8s", "terraform",
    }),
    "shared": frozenset({
        "shared", "common", "utils", "util", "helpers", "helper", "pkg", "config",
        "configs", "constants", "settings", "i18n", "locales", "assets", "theme",
        "styles", "tools", "scripts", "support",
    }),
}

_COMPOUND_TOKENS: dict[str, str] = {
    "domain": "domain",
    "entities": "domain",
    "models": "domain",
    "contracts": "domain",
    "application": "application",
    "services": "application",
    "usecases": "application",
    "infrastructure": "infrastructure",
    "adapters": "infrastructure",
    "gateways": "infrastructure",
    "repositories": "data",
    "persistence": "data",
    "storage": "data",
    "database": "data",
    "controllers": "presentation",
    "webapi": "presentation",
    "api": "presentation",
    "views": "presentation",
    "screens": "presentation",
    "widgets": "presentation",
    "viewmodels": "state",
    "bloc": "state",
    "cubit": "state",
    "providers": "state",
}

_SYMBOL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("controller", re.compile(r"Controller$", re.IGNORECASE)),
    ("router", re.compile(r"(Router|Routes|Handler|Endpoint)$", re.IGNORECASE)),
    ("service", re.compile(r"Service$", re.IGNORECASE)),
    ("usecase", re.compile(r"(UseCase|Interactor)$", re.IGNORECASE)),
    ("repository", re.compile(r"(Repository|Repo|Dao|Dal|DbContext|DataSource)$", re.IGNORECASE)),
    ("viewmodel", re.compile(r"(ViewModel|Bloc|Cubit|Provider|Notifier|Store|Presenter)$", re.IGNORECASE)),
    ("entity", re.compile(r"(Entity|Aggregate|ValueObject|DomainEvent)$", re.IGNORECASE)),
    ("port_adapter", re.compile(r"(Port|Adapter|Gateway)$", re.IGNORECASE)),
    ("model", re.compile(r"(Model|Schema|Dto)$", re.IGNORECASE)),
    ("view", re.compile(r"(View|Screen|Widget|Page|Component)$", re.IGNORECASE)),
)

_UI_FRAMEWORKS = frozenset({"React", "Next.js", "Vue", "Nuxt", "Svelte", "Angular", "Flutter", "Electron", "Tauri"})
_API_FRAMEWORKS = frozenset({
    "FastAPI", "Django", "Flask", "NestJS", "Express", "Fastify", "Hono",
    "ASP.NET Core", "Spring Boot", "Gin", "Fiber", "Echo", "Axum", "Actix Web",
})
_STATE_FRAMEWORKS = frozenset({"BLoC", "Riverpod", "Provider", "Redux", "Zustand", "MobX"})

_LAYER_LABELS: dict[str, dict[str, str]] = {
    "vi": {
        "presentation": "Trình bày & API",
        "state": "Trạng thái & ViewModel",
        "application": "Ứng dụng & Dịch vụ",
        "domain": "Nghiệp vụ (Domain)",
        "data": "Dữ liệu & Lưu trữ",
        "infrastructure": "Hạ tầng & Adapter",
        "features": "Mô-đun tính năng",
        "shared": "Dùng chung & Cấu hình",
        "general": "Mã nguồn chính",
        "tests": "Kiểm thử",
    },
    "en": {
        "presentation": "Presentation & API",
        "state": "State & ViewModel",
        "application": "Application & Services",
        "domain": "Domain & Models",
        "data": "Data & Storage",
        "infrastructure": "Infrastructure & Adapters",
        "features": "Feature Modules",
        "shared": "Shared & Config",
        "general": "Core / General",
        "tests": "Tests",
    },
}

_PATTERN_NAMES: dict[str, dict[str, str]] = {
    "vi": {
        "clean_architecture": "Clean / Hexagonal Architecture",
        "layered_ntier": "Layered (N-Tier)",
        "mvc": "MVC / MVT",
        "mvvm": "MVVM / State-Driven UI",
        "feature_modular": "Feature-based Modular",
        "modular_flat": "Mô-đun phẳng (Modular Flat)",
        "script_or_library": "Script / Thư viện",
    },
    "en": {
        "clean_architecture": "Clean / Hexagonal Architecture",
        "layered_ntier": "Layered (N-Tier)",
        "mvc": "MVC / MVT",
        "mvvm": "MVVM / State-Driven UI",
        "feature_modular": "Feature-based Modular",
        "modular_flat": "Modular Flat",
        "script_or_library": "Script / Library",
    },
}

_LAYER_ORDER: dict[str, tuple[str, ...]] = {
    "clean_architecture": (
        "presentation", "infrastructure", "application", "domain", "data",
        "state", "features", "shared", "general", "tests",
    ),
    "mvvm": (
        "presentation", "state", "application", "domain", "data",
        "infrastructure", "features", "shared", "general", "tests",
    ),
    "feature_modular": (
        "features", "presentation", "state", "application", "domain",
        "data", "infrastructure", "shared", "general", "tests",
    ),
    "default": (
        "presentation", "state", "application", "data", "domain",
        "infrastructure", "features", "shared", "general", "tests",
    ),
}

_VIOLATION_RULES: dict[str, frozenset[tuple[str, str]]] = {
    "clean_architecture": frozenset({
        ("domain", "infrastructure"),
        ("domain", "data"),
        ("domain", "presentation"),
        ("domain", "application"),
        ("application", "presentation"),
        ("application", "infrastructure"),
    }),
    "layered_ntier": frozenset({
        ("data", "presentation"),
        ("data", "application"),
        ("infrastructure", "presentation"),
        ("infrastructure", "application"),
        ("domain", "presentation"),
        ("domain", "application"),
        ("application", "presentation"),
        ("shared", "presentation"),
        ("shared", "application"),
        ("shared", "data"),
    }),
    "mvc": frozenset({
        ("domain", "presentation"),
        ("data", "presentation"),
        ("shared", "presentation"),
    }),
    "mvvm": frozenset({
        ("state", "presentation"),
        ("domain", "presentation"),
        ("domain", "state"),
        ("data", "presentation"),
        ("data", "state"),
        ("shared", "presentation"),
    }),
    "feature_modular": frozenset({
        ("shared", "features"),
        ("domain", "presentation"),
        ("data", "presentation"),
    }),
}


@dataclass
class _ManifestSignals:
    frameworks: list[str] = field(default_factory=list)
    secondary_tags: list[str] = field(default_factory=list)
    state_libs: list[str] = field(default_factory=list)
    has_monorepo: bool = False
    has_cli: bool = False
    has_mcp: bool = False
    has_electron: bool = False
    evidence_paths: list[tuple[str, str]] = field(default_factory=list)


@dataclass
class _GraphSignals:
    allowed_files: list[str]
    prod_files: list[str]
    test_files: list[str]
    languages: Counter[str]
    symbols_per_file: Counter[str]
    node_kinds: Counter[str]
    symbol_hits: Counter[str]
    edges: list[tuple[str, str, int]]
    comm_files: dict[int, list[str]]
    comm_of: dict[str, int]
    arch_role: dict[str, str]
    slice_of: dict[str, str | None]
    subtags: Counter[str]
    role_flows: Counter[tuple[str, str]]
    intra_slice_edges: int
    inter_slice_edges: int


def _safe_read_manifest(root: Path, rel: str, keep_file: Callable[[str], bool] | None) -> str | None:
    """Đọc tệp manifest an toàn trong `root`: kiểm symlink, containment và giới hạn <= 256 KB."""
    clean = rel.replace("\\", "/").strip("/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        return None
    if keep_file is not None and not keep_file(clean):
        return None
    try:
        canonical_root = root.resolve()
        cur = canonical_root
        for part in clean.split("/"):
            cur = cur / part
            st = cur.lstat()
            if stat.S_ISLNK(st.st_mode):
                return None
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_MANIFEST_BYTES:
            return None
        resolved = cur.resolve()
        if not resolved.is_relative_to(canonical_root):
            return None
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(resolved, flags)
        try:
            stream = os.fdopen(fd, "rb")
        except Exception:
            os.close(fd)
            raise
        with stream:
            raw = stream.read(MAX_MANIFEST_BYTES + 1)
        if len(raw) > MAX_MANIFEST_BYTES or b"\x00" in raw:
            return None
        return raw.decode("utf-8", errors="replace")
    except (OSError, ValueError, RuntimeError):
        return None


def _collect_manifest_candidates(root: Path) -> list[str]:
    """Liệt kê tối đa `_MAX_SCAN_MANIFESTS` manifest ở gốc và cấp 1–2 (không đi vào thư mục loại trừ)."""
    names = {
        "package.json", "pnpm-workspace.yaml", "pyproject.toml", "requirements.txt",
        "pubspec.yaml", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts",
    }
    found: list[str] = []
    if not root.is_dir():
        return found

    def scan_dir(directory: Path, prefix: str, depth: int) -> None:
        if len(found) >= _MAX_SCAN_MANIFESTS or depth > 2:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            if len(found) >= _MAX_SCAN_MANIFESTS:
                return
            try:
                if entry.is_symlink():
                    continue
                rel = f"{prefix}/{entry.name}" if prefix else entry.name
                if entry.is_file(follow_symlinks=False):
                    if entry.name in names or entry.name.endswith(".csproj"):
                        found.append(rel)
                elif entry.is_dir(follow_symlinks=False) and entry.name not in _SKIP_MANIFEST_DIRS and not entry.name.startswith("."):
                    subdirs.append((Path(entry.path), rel))
            except OSError:
                continue
        if depth < 2:
            for sub_path, sub_rel in subdirs:
                scan_dir(sub_path, sub_rel, depth + 1)

    scan_dir(root, "", 0)
    return found


def _parse_package_json(text: str, rel: str, sig: _ManifestSignals) -> None:
    try:
        data = json.loads(text)
    except ValueError:
        return
    if not isinstance(data, dict):
        return
    deps: set[str] = set()
    for key in ("dependencies", "devDependencies", "peerDependencies"):
        section = data.get(key)
        if isinstance(section, dict):
            deps.update(str(k).lower() for k in section)
    if "workspaces" in data:
        sig.has_monorepo = True
    if "bin" in data:
        sig.has_cli = True
    mapping = (
        ("next", "Next.js"), ("react", "React"), ("@nestjs/core", "NestJS"),
        ("express", "Express"), ("fastify", "Fastify"), ("hono", "Hono"),
        ("nuxt", "Nuxt"), ("vue", "Vue"), ("svelte", "Svelte"), ("@sveltejs/kit", "Svelte"),
        ("@angular/core", "Angular"), ("electron", "Electron"), ("@tauri-apps/api", "Tauri"),
        ("prisma", "Prisma"), ("@prisma/client", "Prisma"), ("typeorm", "TypeORM"),
        ("drizzle-orm", "Drizzle"), ("mongoose", "Mongoose"),
    )
    for dep, fw in mapping:
        if dep in deps:
            if fw not in sig.frameworks:
                sig.frameworks.append(fw)
            if fw == "Electron":
                sig.has_electron = True
    for dep, lib in (("@reduxjs/toolkit", "Redux"), ("redux", "Redux"), ("zustand", "Zustand"), ("mobx", "MobX")):
        if dep in deps and lib not in sig.state_libs:
            sig.state_libs.append(lib)
    if "@modelcontextprotocol/sdk" in deps:
        sig.has_mcp = True
    if deps:
        sig.evidence_paths.append((rel, "package.json"))


def _parse_pyproject(text: str, rel: str, sig: _ManifestSignals) -> None:
    lower = text.lower()
    deps_text = lower
    try:
        parsed = tomllib.loads(text)
        project = parsed.get("project", {}) if isinstance(parsed, dict) else {}
        if isinstance(project, dict):
            if project.get("scripts"):
                sig.has_cli = True
            dep_list = project.get("dependencies", [])
            if isinstance(dep_list, list):
                deps_text = " ".join(str(x).lower() for x in dep_list) + " " + lower
    except tomllib.TOMLDecodeError:
        pass
    for pkg, fw in (("fastapi", "FastAPI"), ("django", "Django"), ("flask", "Flask"), ("sqlalchemy", "SQLAlchemy"), ("pydantic", "Pydantic")):
        if re.search(rf"\b{re.escape(pkg)}\b", deps_text) and fw not in sig.frameworks:
            sig.frameworks.append(fw)
    if re.search(r"\b(fastmcp|mcp)\b", deps_text):
        sig.has_mcp = True
    sig.evidence_paths.append((rel, "pyproject.toml"))


def _add_unique(items: list[str], value: str) -> None:
    if value not in items:
        items.append(value)


def _parse_pubspec(lower: str, rel: str, sig: _ManifestSignals) -> None:
    _add_unique(sig.frameworks, "Flutter" if re.search(r"(?m)^\s*flutter\s*:", lower) else "Dart")
    for dep, lib in (("flutter_bloc", "BLoC"), ("bloc", "BLoC"), ("riverpod", "Riverpod"), ("provider", "Provider")):
        if re.search(rf"(?m)^\s*{re.escape(dep)}\s*:", lower):
            _add_unique(sig.state_libs, lib)
    sig.evidence_paths.append((rel, "pubspec.yaml"))


def _parse_csproj(lower: str, name: str, rel: str, sig: _ManifestSignals) -> None:
    if "microsoft.net.sdk.web" in lower or "microsoft.aspnetcore" in lower:
        _add_unique(sig.frameworks, "ASP.NET Core")
    if "entityframeworkcore" in lower:
        _add_unique(sig.frameworks, "EF Core")
    if any(tok in lower for tok in ("communitytoolkit.mvvm", "reactiveui", "prism")):
        _add_unique(sig.state_libs, "MVVM")
    sig.evidence_paths.append((rel, name))


def _parse_other_manifest(name: str, text: str, rel: str, sig: _ManifestSignals) -> None:
    lower = text.lower()
    if name == "pnpm-workspace.yaml":
        sig.has_monorepo = True
        sig.evidence_paths.append((rel, "pnpm-workspace.yaml"))
    elif name == "pubspec.yaml":
        _parse_pubspec(lower, rel, sig)
    elif name.endswith(".csproj"):
        _parse_csproj(lower, name, rel, sig)
    elif name == "go.mod":
        for dep, fw in (("gin-gonic/gin", "Gin"), ("gofiber/fiber", "Fiber"), ("labstack/echo", "Echo")):
            if dep in lower:
                _add_unique(sig.frameworks, fw)
        sig.evidence_paths.append((rel, "go.mod"))
    elif name == "Cargo.toml":
        if "[workspace]" in lower:
            sig.has_monorepo = True
        for dep, fw in (("axum", "Axum"), ("actix-web", "Actix Web"), ("tauri", "Tauri")):
            if re.search(rf"\b{re.escape(dep)}\b", lower):
                _add_unique(sig.frameworks, fw)
        sig.evidence_paths.append((rel, "Cargo.toml"))
    elif name in ("requirements.txt", "pom.xml", "build.gradle", "build.gradle.kts"):
        for dep, fw in (("fastapi", "FastAPI"), ("django", "Django"), ("flask", "Flask"), ("spring-boot", "Spring Boot")):
            if dep in lower:
                _add_unique(sig.frameworks, fw)


def _scan_manifests(root: Path, keep_file: Callable[[str], bool] | None) -> _ManifestSignals:
    sig = _ManifestSignals()
    for rel in _collect_manifest_candidates(root):
        text = _safe_read_manifest(root, rel, keep_file)
        if text is None:
            continue
        name = posixpath.basename(rel)
        if name == "package.json":
            _parse_package_json(text, rel, sig)
        elif name == "pyproject.toml":
            _parse_pyproject(text, rel, sig)
        else:
            _parse_other_manifest(name, text, rel, sig)
    return sig


def _is_test_file(rel: str, is_test_flag: int) -> bool:
    if is_test_flag:
        return True
    parts = rel.split("/")
    if any(p.lower() in _TEST_DIRS for p in parts[:-1]):
        return True
    return bool(_TEST_FILE_RE.search(parts[-1]))


def _is_doc_or_asset(rel: str, lang: str) -> bool:
    if lang.lower() in _DOC_OR_ASSET_LANGS:
        return True
    return posixpath.splitext(rel)[1].lower() in _DOC_OR_ASSET_EXTS


def _extract_feature_slice(rel: str) -> str | None:
    match = _FEATURE_SLICE_RE.search(rel)
    if not match:
        return None
    prefix = rel[:match.start()].strip("/")
    container = match.group(1).lower()
    name = match.group(2).lower()
    return f"{prefix}/{container}/{name}" if prefix else f"{container}/{name}"


def _classify_segment(seg: str, *, prefer_state_store: bool) -> str | None:
    low = seg.lower()
    if low == "store":
        return "state" if prefer_state_store else "data"
    for role, names in _ROLE_DIRS.items():
        if low in names:
            return role
    tokens = [tok for tok in _SEG_SPLIT_RE.split(low) if tok]
    if len(tokens) > 1:
        for tok in reversed(tokens):
            mapped = _COMPOUND_TOKENS.get(tok)
            if mapped:
                return mapped
    return None


def _classify_filename(filename: str, *, prefer_state_store: bool) -> tuple[str | None, list[str]]:
    low = filename.lower()
    stem, ext = posixpath.splitext(low)
    tags: list[str] = []
    if ext in (".sql", ".prisma"):
        return "data", ["has_data_files"]
    if ext in (".html", ".jinja", ".jinja2", ".ejs", ".pug", ".cshtml", ".vue", ".svelte"):
        return "presentation", ["has_views"]
    if low in ("urls.py", "router.py", "router.ts", "router.dart", "routes.ts", "routes.py"):
        return "presentation", ["has_routes"]
    if low in ("views.py", "view.py"):
        return "presentation", ["has_views"]
    if low in ("models.py", "model.py"):
        return "domain", ["has_models"]
    if low in ("manage.py", "wsgi.py", "asgi.py"):
        return "shared", ["has_django_entry"]
    if low in ("main.go", "main.dart", "program.cs"):
        return "presentation", ["has_entry"]
    suffix_roles: tuple[tuple[tuple[str, ...], str, str], ...] = (
        (("viewmodel", "_vm", ".vm", "bloc", "cubit", "provider", "notifier", "presenter", "reducer"), "state", "has_state_files"),
        (("controller", "router", "route", "handler", "endpoint", "screen", "widget", "view", "page", "component"), "presentation", "has_pres_files"),
        (("usecase", "use_case", "interactor", "service", "workflow", "pipeline"), "application", "has_app_files"),
        (("repository", "repo", "_dao", ".dao", "_dal", "dbcontext", "datasource"), "data", "has_data_files"),
        (("adapter", "gateway", "client", "driver"), "infrastructure", "has_infra_files"),
        (("entity", "aggregate", "model", "schema", "port", "dto"), "domain", "has_domain_files"),
    )
    for needles, role, tag in suffix_roles:
        if any(stem.endswith(n) or f"_{n}" in stem or f".{n}" in stem for n in needles):
            tags.append(tag)
            return role, tags
    if prefer_state_store and (stem.endswith("store") or stem.endswith("state")):
        return "state", ["has_state_files"]
    return None, tags


def _record_dir_subtags(dirs: list[str], subtags: Counter[str]) -> None:
    low_dirs = {d.lower() for d in dirs}
    tokens = {tok for d in low_dirs for tok in _SEG_SPLIT_RE.split(d) if tok}
    combined = low_dirs | tokens
    checks = (
        ("has_domain_dir", {"domain", "entities", "entity", "aggregates"}),
        ("has_ports_dir", {"ports", "port"}),
        ("has_infra_dir", {"infrastructure", "infra", "adapters", "adapter", "gateways", "gateway"}),
        ("has_app_dir", {"application", "usecases", "use_cases", "usecase", "use_case"}),
        ("has_services_dir", {"services", "service", "pipeline", "analysis"}),
        ("has_repos_dir", {"repositories", "repository", "repos", "repo", "dal", "dao", "storage", "persistence"}),
        ("has_controllers_dir", {"controllers", "controller", "routes", "routers", "api", "interfaces", "handlers"}),
        ("has_views_dir", {"views", "view", "templates", "screens", "screen", "widgets", "widget", "pages", "components"}),
        ("has_models_dir", {"models", "model"}),
        ("has_state_dir", {"viewmodels", "viewmodel", "bloc", "blocs", "cubit", "cubits", "providers", "stores", "state", "redux", "presenters"}),
        ("has_electron_main", {"main"}),
        ("has_electron_preload", {"preload"}),
        ("has_electron_renderer", {"renderer"}),
        ("has_cmd_dir", {"cmd"}),
        ("has_mcp_dir", {"mcp"}),
    )
    for key, needles in checks:
        if combined & needles:
            subtags[key] += 1


def _strip_common_prefix(files: list[str]) -> list[str]:
    if not files:
        return []
    first = files[0].split("/")
    if len(first) > 1 and first[0].lower() in _SOURCE_WRAPPERS:
        prefix = first[0] + "/"
        if all(f.startswith(prefix) for f in files):
            return [f[len(prefix):] for f in files]
    return list(files)


def _classify_file_role(
    rel: str,
    normalized: str,
    *,
    prefer_state_store: bool,
    subtags: Counter[str],
) -> str:
    dirs = normalized.split("/")[:-1]
    all_dirs = rel.split("/")[:-1]
    _record_dir_subtags(all_dirs, subtags)
    # Ưu tiên phân đoạn chuyên biệt gần tệp nhất; bỏ qua vỏ `src`/`lib`/`app`.
    fname = posixpath.basename(rel)
    file_role, file_tags = _classify_filename(fname, prefer_state_store=prefer_state_store)
    for tag in file_tags:
        subtags[tag] += 1

    dir_role: str | None = None
    for seg in reversed(dirs):
        if seg.lower() in _SOURCE_WRAPPERS:
            continue
        mapped = _classify_segment(seg, prefer_state_store=prefer_state_store)
        if mapped:
            dir_role = mapped
            break
    # Nếu thư mục là vỏ chung (`internal`, `features/x`) thì ưu tiên vai trò cụ thể của tệp.
    if dir_role and dir_role != "shared":
        return dir_role
    if file_role:
        return file_role
    if dir_role:
        return dir_role
    return "general"


def _load_allowed_files(
    conn: Any,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, str], list[str], list[str], list[str], Counter[str]]:
    rows = conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    allowed_ids: dict[int, str] = {}
    allowed_files: list[str] = []
    prod_files: list[str] = []
    test_files: list[str] = []
    languages: Counter[str] = Counter()
    for row in rows:
        path = row[1]
        if path == EXTERNAL_FILE or (keep_file is not None and not keep_file(path)):
            continue
        allowed_ids[row[0]] = path
        allowed_files.append(path)
        if _is_test_file(path, row[3]):
            test_files.append(path)
        elif not _is_doc_or_asset(path, row[2]):
            prod_files.append(path)
            languages[row[2]] += 1
    return allowed_ids, allowed_files, prod_files, test_files, languages


def _load_allowed_communities(conn: Any, allowed_set: set[str]) -> tuple[dict[int, list[str]], dict[str, int]]:
    raw_comm: dict[int, list[str]] = defaultdict(list)
    for path, cid in conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = ? AND n.ma_khoi IS NOT NULL ORDER BY 1",
        (NodeKind.FILE.value,),
    ):
        raw_comm[cid].append(path)
    comm_files: dict[int, list[str]] = {}
    comm_of: dict[str, int] = {}
    for cid, paths in raw_comm.items():
        if paths and all(p in allowed_set for p in paths):
            comm_files[cid] = paths
            for p in paths:
                comm_of[p] = cid
    return comm_files, comm_of


def _load_symbol_stats(
    conn: Any,
    allowed_ids: dict[int, str],
    prod_set: set[str],
) -> tuple[Counter[str], Counter[str], Counter[str]]:
    symbols_per_file: Counter[str] = Counter()
    node_kinds: Counter[str] = Counter()
    symbol_hits: Counter[str] = Counter()
    node_rows = conn.execute(
        "SELECT ma_tep, loai_nut, nhan FROM nut WHERE ma_tep IS NOT NULL AND loai_nut <> ?",
        (NodeKind.FILE.value,),
    ).fetchall()
    for ma_tep, kind, label in node_rows:
        path = allowed_ids.get(ma_tep)
        if path is None:
            continue
        symbols_per_file[path] += 1
        if path not in prod_set:
            continue
        node_kinds[kind] += 1
        for hit_key, pat in _SYMBOL_PATTERNS:
            if pat.search(label):
                symbol_hits[hit_key] += 1
    return symbols_per_file, node_kinds, symbol_hits


def _load_edges_and_flows(
    conn: Any,
    allowed_set: set[str],
    prod_set: set[str],
    arch_role: dict[str, str],
    slice_of: dict[str, str | None],
) -> tuple[list[tuple[str, str, int]], Counter[tuple[str, str]], int, int]:
    edge_rows = conn.execute(
        "SELECT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, count(*)"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN (?, ?) AND ns.ma_tep <> nd.ma_tep"
        " GROUP BY 1, 2",
        (EdgeType.IMPORTS.value, EdgeType.CALLS.value),
    ).fetchall()
    edges: list[tuple[str, str, int]] = []
    role_flows: Counter[tuple[str, str]] = Counter()
    intra_slice = 0
    inter_slice = 0
    for src, dst, cnt in edge_rows:
        if src not in allowed_set or dst not in allowed_set:
            continue
        edges.append((src, dst, cnt))
        if src not in prod_set or dst not in prod_set:
            continue
        r_src, r_dst = arch_role.get(src), arch_role.get(dst)
        if r_src and r_dst and r_src != r_dst:
            role_flows[(r_src, r_dst)] += cnt
        s_src, s_dst = slice_of.get(src), slice_of.get(dst)
        if s_src and s_dst:
            if s_src == s_dst:
                intra_slice += cnt
            else:
                inter_slice += cnt
    return edges, role_flows, intra_slice, inter_slice


def _collect_graph_data(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
    manifests: _ManifestSignals,
) -> _GraphSignals:
    conn = store.conn
    allowed_ids, allowed_files, prod_files, test_files, languages = _load_allowed_files(conn, keep_file)
    allowed_set = set(allowed_files)
    prod_set = set(prod_files)
    symbols_per_file, node_kinds, symbol_hits = _load_symbol_stats(conn, allowed_ids, prod_set)
    comm_files, comm_of = _load_allowed_communities(conn, allowed_set)

    has_ui_hint = bool(
        set(manifests.frameworks) & _UI_FRAMEWORKS
        or manifests.state_libs
        or node_kinds[NodeKind.SCREEN.value] > 0
        or node_kinds[NodeKind.WIDGET.value] > 0
        or any(
            seg.lower() in {"screens", "widgets", "components", "views", "pages", "renderer"}
            for f in prod_files for seg in f.split("/")[:-1]
        )
    )

    normalized_prod = _strip_common_prefix(prod_files)
    arch_role: dict[str, str] = {}
    slice_of: dict[str, str | None] = {}
    subtags: Counter[str] = Counter()
    for rel, norm in zip(prod_files, normalized_prod, strict=True):
        arch_role[rel] = _classify_file_role(rel, norm, prefer_state_store=has_ui_hint, subtags=subtags)
        slice_of[rel] = _extract_feature_slice(rel)
    for rel in test_files:
        arch_role[rel] = "tests"
        slice_of[rel] = None

    edges, role_flows, intra_slice, inter_slice = _load_edges_and_flows(
        conn, allowed_set, prod_set, arch_role, slice_of
    )
    return _GraphSignals(
        allowed_files=allowed_files,
        prod_files=prod_files,
        test_files=test_files,
        languages=languages,
        symbols_per_file=symbols_per_file,
        node_kinds=node_kinds,
        symbol_hits=symbol_hits,
        edges=edges,
        comm_files=comm_files,
        comm_of=comm_of,
        arch_role=arch_role,
        slice_of=slice_of,
        subtags=subtags,
        role_flows=role_flows,
        intra_slice_edges=intra_slice,
        inter_slice_edges=inter_slice,
    )


def _score_clean(sig: _GraphSignals) -> float:
    has_domain = sig.subtags["has_domain_dir"] > 0 or sig.symbol_hits["entity"] > 0
    has_infra = sig.subtags["has_infra_dir"] > 0 or sig.subtags["has_ports_dir"] > 0 or sig.symbol_hits["port_adapter"] > 0
    has_app = sig.subtags["has_app_dir"] > 0 or sig.subtags["has_services_dir"] > 0 or sig.symbol_hits["usecase"] > 0
    if not (has_domain and has_infra):
        return 0.0
    score = 0.30
    if has_app:
        score += 0.22
    if sig.subtags["has_ports_dir"] > 0 or sig.symbol_hits["port_adapter"] > 0 or sig.symbol_hits["usecase"] > 0:
        score += 0.14
    inbound = (
        sig.role_flows[("infrastructure", "domain")]
        + sig.role_flows[("application", "domain")]
        + sig.role_flows[("data", "domain")]
        + sig.role_flows[("infrastructure", "application")]
    )
    outbound_viol = sig.role_flows[("domain", "infrastructure")] + sig.role_flows[("domain", "presentation")]
    if sig.role_flows[("infrastructure", "domain")] > 0 or sig.role_flows[("infrastructure", "application")] > 0:
        score += 0.22
    elif inbound > 0:
        score += 0.12
    if inbound > 0 and outbound_viol == 0:
        score += 0.10
    elif outbound_viol > 0 and inbound == 0:
        score -= 0.08
    return max(0.0, min(1.0, score))


def _score_layered(sig: _GraphSignals) -> float:
    role_counts = Counter(sig.arch_role[f] for f in sig.prod_files)
    pres = role_counts["presentation"] > 0
    app = role_counts["application"] > 0
    data = role_counts["data"] > 0
    dom = role_counts["domain"] > 0
    layers_present = int(pres) + int(app) + int(data) + int(dom)
    if layers_present < 2 or not (app or data):
        return 0.0
    score = 0.18 * min(layers_present, 3)
    if pres and app and data:
        score += 0.12
    forward = (
        sig.role_flows[("presentation", "application")]
        + sig.role_flows[("application", "data")]
        + sig.role_flows[("application", "domain")]
        + sig.role_flows[("data", "domain")]
    )
    reverse = (
        sig.role_flows[("data", "presentation")]
        + sig.role_flows[("data", "application")]
        + sig.role_flows[("domain", "presentation")]
        + sig.role_flows[("application", "presentation")]
    )
    if forward > 0 and forward >= reverse:
        score += 0.20 if (sig.role_flows[("presentation", "application")] > 0 and sig.role_flows[("application", "data")] > 0) else 0.12
    if sig.symbol_hits["controller"] + sig.symbol_hits["service"] + sig.symbol_hits["repository"] >= 2:
        score += 0.10
    if sig.node_kinds[NodeKind.ROUTE.value] > 0 or sig.node_kinds[NodeKind.TABLE.value] > 0:
        score += 0.06
    # Nếu có đảo chiều phụ thuộc đặc trưng Clean Architecture (infra -> domain), nhường Clean.
    if sig.subtags["has_infra_dir"] > 0 and sig.subtags["has_domain_dir"] > 0 and sig.role_flows[("infrastructure", "domain")] > 0:
        score -= 0.18
    # Nếu đa số mã nguồn đã gom theo feature slice nội kết, nhường Feature-based Modular.
    slices = {sl for sl in sig.slice_of.values() if sl}
    sliced_count = sum(1 for f in sig.prod_files if sig.slice_of.get(f))
    if len(slices) >= 2 and sig.prod_files and (sliced_count / len(sig.prod_files)) >= 0.50 and sig.intra_slice_edges >= sig.inter_slice_edges:
        score -= 0.16
    return max(0.0, min(1.0, score))


def _score_mvc(sig: _GraphSignals, manifests: _ManifestSignals) -> float:
    has_models = sig.subtags["has_models_dir"] > 0 or sig.subtags["has_models"] > 0 or sig.symbol_hits["model"] > 0
    has_views = sig.subtags["has_views_dir"] > 0 or sig.subtags["has_views"] > 0
    has_controllers = (
        sig.subtags["has_controllers_dir"] > 0
        or sig.subtags["has_routes"] > 0
        or sig.symbol_hits["controller"] > 0
        or "Django" in manifests.frameworks
    )
    if not (has_models and has_views and has_controllers):
        return 0.0
    score = 0.56
    if sig.subtags["has_models_dir"] > 0 and sig.subtags["has_views_dir"] > 0 and sig.subtags["has_controllers_dir"] > 0:
        score += 0.14
    if "Django" in manifests.frameworks or sig.subtags["has_django_entry"] > 0:
        score += 0.12
    if sig.role_flows[("presentation", "domain")] > 0 or sig.role_flows[("presentation", "data")] > 0:
        score += 0.12
    # Nếu có services + repositories rõ rệt thì ưu tiên Layered hơn MVC thuần.
    if sig.subtags["has_services_dir"] > 0 and sig.subtags["has_repos_dir"] > 0:
        score -= 0.25
    if sig.subtags["has_state_dir"] > 0 or sig.symbol_hits["viewmodel"] >= 2:
        score -= 0.22
    return max(0.0, min(1.0, score))


def _score_mvvm(sig: _GraphSignals, manifests: _ManifestSignals) -> float:
    has_ui = (
        sig.subtags["has_views_dir"] > 0
        or sig.node_kinds[NodeKind.SCREEN.value] > 0
        or sig.node_kinds[NodeKind.WIDGET.value] > 0
        or bool(set(manifests.frameworks) & _UI_FRAMEWORKS)
    )
    has_state = (
        sig.subtags["has_state_dir"] > 0
        or sig.subtags["has_state_files"] > 0
        or sig.symbol_hits["viewmodel"] > 0
        or bool(manifests.state_libs)
    )
    if not (has_ui and has_state):
        return 0.0
    score = 0.44
    if sig.subtags["has_state_dir"] > 0:
        score += 0.14
    if sig.symbol_hits["viewmodel"] >= 2 or manifests.state_libs:
        score += 0.12
    if sig.node_kinds[NodeKind.SCREEN.value] > 0 or sig.node_kinds[NodeKind.WIDGET.value] > 0:
        score += 0.10
    if sig.role_flows[("presentation", "state")] > 0:
        score += 0.16
    if sig.role_flows[("state", "domain")] > 0 or sig.role_flows[("state", "application")] > 0 or sig.role_flows[("state", "data")] > 0:
        score += 0.06
    return max(0.0, min(1.0, score))


def _score_feature_modular(sig: _GraphSignals) -> float:
    total = len(sig.prod_files)
    if total == 0:
        return 0.0
    by_slice: dict[str, list[str]] = defaultdict(list)
    for f in sig.prod_files:
        sl = sig.slice_of.get(f)
        if sl:
            by_slice[sl].append(f)
    if len(by_slice) < 2:
        return 0.0
    sliced_files = sum(len(fs) for fs in by_slice.values())
    ratio = sliced_files / total
    if ratio < 0.25:
        return 0.0
    score = 0.22 + (0.36 if ratio >= 0.40 else 0.22)
    if len(by_slice) >= 3:
        score += 0.10
    total_slice_edges = sig.intra_slice_edges + sig.inter_slice_edges
    if total_slice_edges > 0:
        density = sig.intra_slice_edges / total_slice_edges
        if sig.intra_slice_edges > sig.inter_slice_edges:
            score += 0.22
        elif density >= 0.4:
            score += 0.08
        else:
            score -= 0.12
    # Kiểm tra cấu trúc lặp lại giữa các slice (ví dụ nhiều slice có cùng hậu tố vai trò).
    multi_file_slices = sum(1 for fs in by_slice.values() if len(fs) >= 2)
    if multi_file_slices >= 2:
        score += 0.10
    return max(0.0, min(1.0, score))


def _select_pattern(sig: _GraphSignals, manifests: _ManifestSignals) -> tuple[str, float, str]:
    total = len(sig.prod_files)
    if total < 3:
        return "script_or_library", round(min(0.30, 0.10 * total), 2), "low"
    candidates = [
        ("clean_architecture", _score_clean(sig)),
        ("feature_modular", _score_feature_modular(sig)),
        ("mvvm", _score_mvvm(sig, manifests)),
        ("mvc", _score_mvc(sig, manifests)),
        ("layered_ntier", _score_layered(sig)),
    ]
    candidates.sort(key=lambda item: (-item[1], item[0]))
    best_id, best_score = candidates[0]
    runner_score = candidates[1][1]
    if best_score < 0.35:
        has_subdirs = any("/" in f for f in sig.prod_files)
        fallback = "modular_flat" if (has_subdirs or total >= 5) else "script_or_library"
        return fallback, round(max(0.15, best_score), 2), "low"
    if best_score >= 0.78 or (best_score >= 0.68 and best_score - runner_score >= 0.08):
        confidence = "high"
    elif best_score >= 0.45:
        confidence = "medium"
    else:
        confidence = "low"
    return best_id, round(best_score, 2), confidence


def _partition_allowed(
    files: list[str],
    base: str,
    comm_files: dict[int, list[str]],
    comm_of: dict[str, int],
) -> list[tuple[str, str, list[str]]]:
    """Bản sao thuật toán chia khối của `analysis/arch/builder.py` trên tập tệp đã lọc `keep_file`."""
    while True:
        dirs: dict[str, list[str]] = defaultdict(list)
        loose: list[str] = []
        for f in files:
            rest = f[len(base) + 1:] if base else f
            seg, sep, _ = rest.partition("/")
            (dirs[seg] if sep else loose).append(f)
        if not loose and len(dirs) == 1:
            seg = next(iter(dirs))
            base = f"{base}/{seg}" if base else seg
            continue
        break
    items: list[tuple[str, str, list[str]]] = [
        (f"dir:{base}/{s}" if base else f"dir:{s}", s, fs) for s, fs in dirs.items()
    ]
    loose_items: list[tuple[str, str, list[str]]] = [(f"file:{f}", posixpath.basename(f), [f]) for f in loose]
    if len(items) + len(loose_items) > MAX_BLOCKS and len(loose) >= MANY_LOOSE_FILES and comm_files:
        loose_set = set(loose)
        pure = sorted(
            k for k in {comm_of[f] for f in loose if f in comm_of}
            if set(comm_files[k]) <= loose_set
        )
        in_comm = {f for k in pure for f in comm_files[k]}
        loose_items = [it for it in loose_items if it[2][0] not in in_comm]
        items += [(f"com:{k}", f"com:{k}", list(comm_files[k])) for k in pure]
    items += loose_items
    items.sort(key=lambda it: (-len(it[2]), it[1]))
    if len(items) <= MAX_BLOCKS:
        return items
    overflow = items[KEEP:]
    overflow_id = f"more:dir:{base}" if base else "more:"
    return [*items[:KEEP], (overflow_id, "more", [f for _, _, fs in overflow for f in fs])]


def _compute_block_ids_by_layer(
    sig: _GraphSignals,
    final_role: dict[str, str],
) -> dict[str, list[str]]:
    """Ánh xạ mỗi tầng sang các `block_id` khớp `builder.py` (mức gốc + tối đa 3 cấp drill-down)."""
    by_layer: dict[str, set[str]] = defaultdict(set)
    if not sig.allowed_files:
        return {}

    def walk(files: list[str], base: str, depth: int) -> None:
        items = _partition_allowed(files, base, sig.comm_files, sig.comm_of)
        for bid, _, block_files in items:
            roles_in_block = {final_role[f] for f in block_files if f in final_role}
            for role in roles_in_block:
                if len(by_layer[role]) < _MAX_BLOCK_IDS_PER_LAYER:
                    by_layer[role].add(bid)
            if depth < 3 and bid.startswith("dir:") and len(roles_in_block) > 1:
                walk(block_files, bid[4:], depth + 1)

    walk(sig.allowed_files, "", 0)
    return {role: sorted(ids) for role, ids in by_layer.items()}


def _build_secondary_tags(sig: _GraphSignals, manifests: _ManifestSignals) -> list[str]:
    tags: list[str] = []
    top_dirs = {f.split("/")[0].lower() for f in sig.allowed_files if "/" in f}
    if manifests.has_monorepo or len(top_dirs & _WORKSPACE_TOP_DIRS) >= 2:
        tags.append("Monorepo")
    if manifests.has_electron and sig.subtags["has_electron_main"] > 0 and sig.subtags["has_electron_renderer"] > 0:
        tags.append("Electron Main/Preload/Renderer" if sig.subtags["has_electron_preload"] > 0 else "Electron Main/Renderer")
    elif manifests.has_electron or "Tauri" in manifests.frameworks:
        tags.append("Desktop App")
    if manifests.has_mcp or sig.subtags["has_mcp_dir"] > 0:
        tags.append("MCP Server")
    if sig.node_kinds[NodeKind.ROUTE.value] > 0 or bool(set(manifests.frameworks) & _API_FRAMEWORKS):
        tags.append("Web API")
    if manifests.has_cli or sig.subtags["has_cmd_dir"] > 0:
        tags.append("CLI")
    major_langs = [lang for lang, cnt in sig.languages.items() if cnt >= 2]
    if len(major_langs) >= 2:
        tags.append("Multi-Language")
    for lib in manifests.state_libs:
        if lib not in tags and lib not in manifests.frameworks:
            tags.append(lib)
    return tags


def _build_layer_flows(
    primary_id: str,
    sig: _GraphSignals,
    final_role: dict[str, str],
) -> tuple[list[dict[str, Any]], int]:
    prod_set = set(sig.prod_files)
    counts: Counter[tuple[str, str]] = Counter()
    for src, dst, cnt in sig.edges:
        if src not in prod_set or dst not in prod_set:
            continue
        r_src, r_dst = final_role.get(src), final_role.get(dst)
        if r_src and r_dst and r_src != r_dst:
            counts[(r_src, r_dst)] += cnt
    rules = _VIOLATION_RULES.get(primary_id, frozenset())
    flows: list[dict[str, Any]] = []
    violations = 0
    for (src_role, dst_role), cnt in counts.items():
        viol = (src_role, dst_role) in rules
        if viol:
            violations += cnt
        flows.append({
            "from_layer": f"layer:{src_role}",
            "to_layer": f"layer:{dst_role}",
            "edge_count": cnt,
            "is_violation": viol,
        })
    flows.sort(key=lambda item: (not item["is_violation"], -item["edge_count"], item["from_layer"], item["to_layer"]))
    return flows, violations


def _build_summary(
    primary_id: str,
    lang: str,
    layers: list[dict[str, Any]],
    violations: int,
    sig: _GraphSignals,
) -> str:
    prod_layers = [layer["label"] for layer in layers if layer["role"] != "tests"]
    layer_preview = ", ".join(prod_layers[:4])
    slice_count = len({s for s in sig.slice_of.values() if s})
    if lang == "en":
        base_map = {
            "clean_architecture": f"Separated into inward-pointing Clean/Hexagonal layers ({layer_preview}).",
            "layered_ntier": f"Organized in horizontal N-Tier layers ({layer_preview}) with top-down dependencies.",
            "mvc": f"Follows Model-View-Controller / MVT separation across {layer_preview}.",
            "mvvm": f"UI presentation delegates state management to ViewModel/State modules ({layer_preview}).",
            "feature_modular": f"Codebase is grouped into {slice_count} vertical feature slices with cohesive internal imports.",
            "modular_flat": "Files are organized in a flat or custom folder layout without a strong dominant architectural pattern.",
            "script_or_library": "Small or library-style codebase without multi-tier architectural layering.",
        }
        text = base_map.get(primary_id, base_map["modular_flat"])
        if violations > 0:
            text += f" Detected {violations} layer dependency violation(s)."
        return text
    base_map_vi = {
        "clean_architecture": f"Mã nguồn tách lớp kiểu Clean/Hexagonal hướng phụ thuộc vào lõi ({layer_preview}).",
        "layered_ntier": f"Mã nguồn phân tầng ngang N-Tier ({layer_preview}) theo luồng phụ thuộc xuôi chiều.",
        "mvc": f"Mã nguồn tách rõ ba thành phần Model–View–Controller/MVT ({layer_preview}).",
        "mvvm": f"Giao diện tách khỏi logic trạng thái qua các tầng ViewModel/State ({layer_preview}).",
        "feature_modular": f"Mã nguồn chia theo {slice_count} mô-đun tính năng dọc với mật độ liên kết nội bộ cao.",
        "modular_flat": "Mã nguồn tổ chức phẳng hoặc theo cấu trúc riêng, chưa đủ tín hiệu trội của một mẫu kiến trúc chuẩn.",
        "script_or_library": "Dự án quy mô nhỏ hoặc dạng thư viện/script, chưa phân tầng kiến trúc rõ rệt.",
    }
    text = base_map_vi.get(primary_id, base_map_vi["modular_flat"])
    if violations > 0:
        text += f" Phát hiện {violations} cạnh vi phạm chiều phụ thuộc giữa các tầng."
    return text


def _build_evidence(
    lang: str,
    layers: list[dict[str, Any]],
    layer_flows: list[dict[str, Any]],
    manifests: _ManifestSignals,
) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    label_by_id = {layer["id"]: layer["label"] for layer in layers}
    for layer in layers:
        if layer["role"] == "tests" or not layer["sample_paths"]:
            continue
        reason = (
            f"{layer['files']} files, {layer['symbols']} symbols in {layer['label']}"
            if lang == "en"
            else f"{layer['files']} tệp, {layer['symbols']} ký hiệu thuộc tầng {layer['label']}"
        )
        out.append({"label": layer["label"], "path": layer["sample_paths"][0], "reason": reason})
        if len(out) >= 4:
            break
    for flow in layer_flows[:2]:
        if len(out) >= _MAX_EVIDENCE:
            break
        src_name = label_by_id.get(flow["from_layer"], flow["from_layer"])
        dst_name = label_by_id.get(flow["to_layer"], flow["to_layer"])
        src_layer = next((layer for layer in layers if layer["id"] == flow["from_layer"]), None)
        path = src_layer["sample_paths"][0] if src_layer and src_layer["sample_paths"] else ""
        if flow["is_violation"]:
            reason = (
                f"Dependency violation: {flow['edge_count']} edge(s) from {src_name} to {dst_name}"
                if lang == "en"
                else f"Vi phạm chiều phụ thuộc: {flow['edge_count']} cạnh từ {src_name} tới {dst_name}"
            )
        else:
            reason = (
                f"{flow['edge_count']} import/call edge(s) from {src_name} to {dst_name}"
                if lang == "en"
                else f"{flow['edge_count']} cạnh import/gọi từ {src_name} sang {dst_name}"
            )
        out.append({"label": f"{src_name} → {dst_name}", "path": path, "reason": reason})
    if len(out) < _MAX_EVIDENCE and manifests.evidence_paths and manifests.frameworks:
        rel, name = manifests.evidence_paths[0]
        fw_text = ", ".join(manifests.frameworks[:4])
        reason = f"Manifest {name} declares {fw_text}" if lang == "en" else f"Manifest {name} khai báo {fw_text}"
        out.append({"label": name, "path": rel, "reason": reason})
    return out[:_MAX_EVIDENCE]


def detect_arch_pattern(
    store: GraphStore,
    root: Path,
    *,
    lang: str = "vi",
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Phát hiện mô hình kiến trúc, phân tầng thực tế và vi phạm phụ thuộc của dự án."""
    locale = "en" if lang == "en" else "vi"
    manifests = _scan_manifests(root, keep_file)
    sig = _collect_graph_data(store, keep_file, manifests)
    primary_id, score, confidence = _select_pattern(sig, manifests)

    final_role: dict[str, str] = {}
    for f in sig.prod_files:
        if primary_id == "feature_modular" and sig.slice_of.get(f):
            final_role[f] = "features"
        else:
            final_role[f] = sig.arch_role[f]
    for f in sig.test_files:
        final_role[f] = "tests"

    block_ids_by_layer = _compute_block_ids_by_layer(sig, final_role)
    files_by_role: dict[str, list[str]] = defaultdict(list)
    for f, role in final_role.items():
        files_by_role[role].append(f)

    order = _LAYER_ORDER.get(primary_id, _LAYER_ORDER["default"])
    labels = _LAYER_LABELS[locale]
    layers: list[dict[str, Any]] = []
    for role in order:
        role_files = sorted(files_by_role.get(role, ()))
        if not role_files:
            continue
        layers.append({
            "id": f"layer:{role}",
            "label": labels[role],
            "role": role,
            "files": len(role_files),
            "symbols": sum(sig.symbols_per_file[f] for f in role_files),
            "sample_paths": role_files[:_MAX_SAMPLE_PATHS],
            "block_ids": block_ids_by_layer.get(role, []),
        })

    layer_flows, violations = _build_layer_flows(primary_id, sig, final_role)
    secondary_tags = _build_secondary_tags(sig, manifests)
    summary = _build_summary(primary_id, locale, layers, violations, sig)
    evidence = _build_evidence(locale, layers, layer_flows, manifests)

    return {
        "primary_id": primary_id,
        "primary_name": _PATTERN_NAMES[locale][primary_id],
        "confidence": confidence,
        "score": score,
        "summary": summary,
        "secondary_tags": secondary_tags,
        "frameworks": manifests.frameworks,
        "layers": layers,
        "layer_flows": layer_flows,
        "violations_count": violations,
        "evidence": evidence,
    }
