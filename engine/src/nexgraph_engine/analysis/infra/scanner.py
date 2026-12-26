"""Phân tích Hạ tầng, Pipeline CI/CD và Cấu hình biến môi trường (100% offline, bảo vệ bí mật tuyệt đối).

Quy tắc bảo mật cứng:
- TUYỆT ĐỐI không mở hoặc đọc `.env`, `.env.local`, `.env.development`, `.env.production`, `.env.staging`, `.env.test`
  hay bất kỳ tệp `.env.*` thật nào. Chỉ đọc `.env.example`, `.env.sample`, `.env.template` (chỉ trích tên khoá).
- Với `Dockerfile*`, `docker-compose*.yml`, K8s YAML, Helm, OCI, IaC, GitHub Actions, GitLab CI: CHỈ trích tên khoá
  biến môi trường, TUYỆT ĐỐI không trích hay lưu giá trị chuỗi đi kèm. Tuyệt đối không chạy script CI/build/helm.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import shlex
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any

import yaml

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_INFRA_FILE_BYTES = 512 * 1024
MAX_CODE_SCAN_BYTES = 1_048_576
_MAX_SCAN_DEPTH = 5
_MAX_INFRA_FILES = 300
_MAX_OTHER_YAML_FILES = 160
_MAX_EVIDENCE = 12

_SECURITY_NOTE = (
    "Secret values and dotenv files are never read; "
    "only key names are recorded with value_redacted=true."
)

_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", ".venv", "venv", "node_modules", "dist", "build",
    "out", "target", "__pycache__", ".dart_tool", ".mypy_cache", ".pytest_cache",
})
_TEST_DIRS = frozenset({"test", "tests", "__tests__", "spec", "specs", "e2e", "fixtures", "testdata"})
_TEST_FILE_RE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|dart|rb|rs)$|\.(test|spec)\.[^.]+$|Tests?\.(java|cs|kt|php)$)",
    re.IGNORECASE,
)

_ALLOWED_ENV_EXAMPLE_RE = re.compile(
    r"^\.env(?:\.[a-z0-9_-]+)?\.(?:example|sample|template)$",
    re.IGNORECASE,
)
_ENV_KEY_LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Z_][A-Z0-9_]{1,100})\s*=")
_ENV_KEY_NAME_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,100}$")

_NON_DOCKERFILE_EXTS = frozenset({
    ".dockerignore", ".md", ".markdown", ".txt", ".rst", ".json", ".yaml", ".yml",
    ".toml", ".xml", ".sh", ".ps1", ".bat", ".py", ".ts", ".js", ".go", ".rs",
    ".java", ".cs", ".lock", ".bak", ".orig", ".example", ".sample", ".template",
})
_COMPOSE_RE = re.compile(r"^(?:docker-)?compose(?:[.-][a-z0-9_-]+)?\.ya?ml$", re.IGNORECASE)
_NON_K8S_YAML_NAMES = frozenset({
    "pnpm-lock.yaml", "pnpm-workspace.yaml", "pubspec.yaml", "mkdocs.yml", "mkdocs.yaml",
    ".pre-commit-config.yaml", ".pre-commit-config.yml", ".coderabbit.yaml", ".coderabbit.yml",
    "codecov.yml", "codecov.yaml", "dependabot.yml", "dependabot.yaml", "funding.yml",
    "renovate.yml", "renovate.yaml", "yarn.lock", "conda.yml", "environment.yml",
    "readthedocs.yml", ".readthedocs.yaml", "openapi.yaml", "openapi.yml", "swagger.yaml",
    "swagger.yml", "tsconfig.yaml", "buf.yaml", "buf.gen.yaml", "taskfile.yml",
})
_NON_K8S_PATH_SEGMENTS = frozenset({
    "issue_template", "discussion_template", "pull_request_template",
    "fixtures", "fixture", "testdata", "snapshots", "eval", "evals",
})
_YAML_EXT_RE = re.compile(r"\.ya?ml$", re.IGNORECASE)
_HELM_VALUES_RE = re.compile(r"^values(?:[.-][a-z0-9_-]+)?\.ya?ml$", re.IGNORECASE)
_HELM_CHART_RE = re.compile(r"^chart\.ya?ml$", re.IGNORECASE)
_HELM_TEMPLATE_EXT_RE = re.compile(r"\.(?:ya?ml|tpl)$", re.IGNORECASE)
_OCI_JSON_RE = re.compile(r"^(?:.*oci.*\.json|oci-manifest\.json|artifact\.json|index\.json|manifest\.json)$", re.IGNORECASE)
_HELM_VALUES_REF_RE = re.compile(r"\.Values\.([A-Za-z0-9_][A-Za-z0-9_.-]*)")
_DOCKER_BUILD_CMD_RE = re.compile(r"\b(?:docker|podman|nerdctl|buildah)\s+(?:buildx\s+)?build\b")
_IMAGE_REF_OK_RE = re.compile(r"^[a-z0-9][a-z0-9._:/@-]*$", re.IGNORECASE)

_K8S_WORKLOAD_KINDS = frozenset({"Deployment", "StatefulSet", "Job", "CronJob", "DaemonSet"})
_K8S_ALLOWED_KINDS = _K8S_WORKLOAD_KINDS | frozenset({"Service", "Ingress", "ConfigMap"})

_GITLAB_RESERVED_TOP_KEYS = frozenset({
    "stages", "variables", "default", "include", "workflow", "image",
    "services", "before_script", "after_script", "cache",
})

_DOC_OR_ASSET_LANGS = frozenset({
    "markdown", "docx", "pdf", "xlsx", "media", "image", "external", "google_workspace", "text", "config",
})
_DOC_OR_ASSET_EXTS = frozenset({
    ".md", ".markdown", ".rst", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".svg", ".ico", ".pdf", ".docx", ".xlsx", ".mp3", ".mp4", ".wav", ".lock",
})

_ENV_USAGE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bprocess\.env\.([A-Z_][A-Z0-9_]{1,100})\b"),
    re.compile(r"""\bprocess\.env\s*\[\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]\s*\]"""),
    re.compile(r"\bimport\.meta\.env\.([A-Z_][A-Z0-9_]{1,100})\b"),
    re.compile(r"""\bos\.getenv\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bos\.environ(?:\.get)?\s*[\(\[]\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bSystem\.getenv\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bEnvironment\.GetEnvironmentVariable\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bos\.Getenv\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bos\.LookupEnv\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\b(?:std::)?env::(?:var|var_os)\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bString\.fromEnvironment\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bENV\s*(?:\[\s*|\.fetch\s*\(\s*)['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
)


def _is_dockerfile_name(name: str) -> bool:
    low = name.lower()
    if low == "dockerfile" or low.endswith(".dockerfile"):
        return True
    if low.startswith(("dockerfile.", "dockerfile-")):
        return not any(low.endswith(ext) for ext in _NON_DOCKERFILE_EXTS)
    return False


def _is_test_path(rel_path: str) -> bool:
    parts = rel_path.replace("\\", "/").split("/")
    if any(p.lower() in _TEST_DIRS for p in parts[:-1]):
        return True
    return bool(_TEST_FILE_RE.search(parts[-1]))


def is_allowed_env_example(filename: str) -> bool:
    """Chỉ cho phép tệp mẫu `.env.example`/`.env.sample`/`.env.template`; mọi `.env*` khác đều bị cấm."""
    return bool(_ALLOWED_ENV_EXAMPLE_RE.fullmatch(filename.strip()))


def _is_forbidden_env_path(rel_path: str) -> bool:
    base = posixpath.basename(rel_path.replace("\\", "/")).lower()
    if base == ".env" or base.startswith(".env."):
        return not is_allowed_env_example(base)
    return False


def _safe_read_text(
    root: Path,
    rel_path: str,
    *,
    max_bytes: int,
    keep_file: Callable[[str], bool] | None,
) -> str | None:
    clean = rel_path.replace("\\", "/").strip("/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        return None
    if _is_forbidden_env_path(clean):
        return None
    if keep_file is not None and not keep_file(clean):
        return None
    try:
        _, raw = read_contained_bytes(root, clean, max_bytes=max_bytes)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError, ValueError):
        return None
    if b"\x00" in raw:
        return None
    text = raw.decode("utf-8", errors="replace")
    return text[1:] if text.startswith("\ufeff") else text


def _normalize_rel_context(raw: str | None, *, base_dir: str = "") -> str | None:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.strip().strip("'\"").replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or "${" in cleaned or "{{" in cleaned:
        return None
    joined = posixpath.normpath(f"{base_dir}/{cleaned}" if base_dir else cleaned)
    if joined == "..":
        return None
    if joined.startswith("../") or "/../" in joined:
        return None
    return joined


def _split_image_ref(raw: str | None) -> tuple[str, str | None, str | None] | None:
    if not raw or not isinstance(raw, str):
        return None
    ref = raw.strip().strip("'\"")
    if not ref or "${" in ref or "{{" in ref or not _IMAGE_REF_OK_RE.fullmatch(ref):
        return None
    digest: str | None = None
    if "@" in ref:
        ref_part, dig_part = ref.split("@", 1)
        ref = ref_part
        digest = dig_part or None
    last_slash = ref.rfind("/")
    last_colon = ref.rfind(":")
    if last_colon > last_slash:
        image = ref[:last_colon]
        tag: str | None = ref[last_colon + 1 :] or None
    else:
        image = ref
        tag = None
    if not image:
        return None
    return image, tag, digest


def _classify_infra_file(name: str, rel: str) -> str | None:
    if _is_forbidden_env_path(rel):
        return None
    low = name.lower()
    if is_allowed_env_example(name):
        return "env_examples"
    if _is_dockerfile_name(name):
        return "dockerfiles"
    if _COMPOSE_RE.match(name):
        return "composes"
    if (rel.startswith(".github/workflows/") or "/.github/workflows/" in rel) and _YAML_EXT_RE.search(low):
        return "workflows"
    if rel == ".gitlab-ci.yml" or rel.endswith("/.gitlab-ci.yml"):
        return "gitlab_ci"
    if _HELM_CHART_RE.match(name):
        return "helm_charts"
    if _HELM_VALUES_RE.match(name):
        return "helm_values"
    if "/templates/" in f"/{rel}" and _HELM_TEMPLATE_EXT_RE.search(low):
        return "helm_templates"
    if _OCI_JSON_RE.match(name):
        return "oci_manifests"
    if low.endswith(".tf"):
        return "iac_tf"
    if _YAML_EXT_RE.search(low):
        if low in _NON_K8S_YAML_NAMES:
            return None
        segs = {p.lower() for p in rel.split("/")[:-1]}
        if segs & (_NON_K8S_PATH_SEGMENTS | _TEST_DIRS):
            return None
        return "yaml_other"
    return None


def _discover_infra_candidates(root: Path) -> dict[str, list[str]]:
    buckets: dict[str, list[str]] = {
        "env_examples": [],
        "dockerfiles": [],
        "composes": [],
        "workflows": [],
        "gitlab_ci": [],
        "helm_charts": [],
        "helm_values": [],
        "helm_templates": [],
        "oci_manifests": [],
        "iac_tf": [],
        "yaml_other": [],
    }
    if not root.is_dir():
        return buckets
    primary_found = 0

    def walk(directory: Path, prefix: str, depth: int) -> None:
        nonlocal primary_found
        if depth > _MAX_SCAN_DEPTH or primary_found >= _MAX_INFRA_FILES:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            if primary_found >= _MAX_INFRA_FILES:
                return
            try:
                if entry.is_symlink():
                    continue
                rel = f"{prefix}/{entry.name}" if prefix else entry.name
                if entry.is_file(follow_symlinks=False):
                    bucket = _classify_infra_file(entry.name, rel)
                    if bucket is None:
                        continue
                    if bucket == "yaml_other":
                        if len(buckets["yaml_other"]) < _MAX_OTHER_YAML_FILES:
                            buckets["yaml_other"].append(rel)
                    else:
                        buckets[bucket].append(rel)
                        primary_found += 1
                elif entry.is_dir(follow_symlinks=False):
                    if entry.name.lower() in _SKIP_DIRS or (entry.name.startswith(".") and entry.name != ".github"):
                        continue
                    subdirs.append((Path(entry.path), rel))
            except OSError:
                continue
        if depth < _MAX_SCAN_DEPTH:
            for sub_path, sub_rel in subdirs:
                walk(sub_path, sub_rel, depth + 1)

    walk(root, "", 0)
    return buckets


def _extract_env_keys_from_block(block: Any) -> list[str]:
    """Chỉ trích TÊN KHOÁ từ block `environment:` / `env:` / `variables:`, tuyệt đối bỏ qua giá trị."""
    keys: list[str] = []
    if isinstance(block, dict):
        for k in block:
            key = str(k).strip()
            if key and key not in keys:
                keys.append(key)
    elif isinstance(block, list):
        for item in block:
            if isinstance(item, str):
                key = item.split("=", 1)[0].strip()
                if key and key not in keys:
                    keys.append(key)
    return keys


def _join_dockerfile_lines(text: str) -> list[tuple[int, str]]:
    joined: list[tuple[int, str]] = []
    buf = ""
    start_line: int | None = None
    for idx, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.rstrip()
        if start_line is None:
            start_line = idx
        if stripped.endswith("\\") and not stripped.lstrip().startswith("#"):
            buf += stripped[:-1] + " "
        else:
            buf += stripped
            joined.append((start_line, buf))
            buf = ""
            start_line = None
    if buf and start_line is not None:
        joined.append((start_line, buf))
    return joined


def _extract_dockerfile_env_keys(rest: str, directive: str) -> list[str]:
    keys: list[str] = []
    if directive == "ARG":
        key = rest.split("=", 1)[0].strip().split()[0] if rest.strip() else ""
        if key and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            keys.append(key)
        return keys
    try:
        tokens = shlex.split(rest, posix=True)
    except ValueError:
        tokens = rest.split()
    if any("=" in tok for tok in tokens):
        for tok in tokens:
            if "=" not in tok:
                continue
            cand = tok.split("=", 1)[0].strip()
            if cand and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", cand) and cand not in keys:
                keys.append(cand)
    elif tokens and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", tokens[0]):
        keys.append(tokens[0])
    return keys


def _parse_dockerfile(rel: str, text: str) -> dict[str, Any]:
    images: list[str] = []
    ports: list[str] = []
    env_keys: list[str] = []
    stages: list[str] = []
    env_key_lines: list[tuple[str, int]] = []

    for lineno, line in _join_dockerfile_lines(text):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split(None, 1)
        if len(parts) < 2:
            continue
        instr, rest = parts[0].upper(), parts[1].strip()
        if instr == "FROM":
            tokens = rest.split()
            idx = 0
            while idx < len(tokens) and tokens[idx].startswith("--"):
                idx += 1
            if idx < len(tokens):
                img = tokens[idx]
                if img not in images:
                    images.append(img)
                if idx + 2 < len(tokens) and tokens[idx + 1].upper() == "AS" and tokens[idx + 2] not in stages:
                    stages.append(tokens[idx + 2])
        elif instr == "EXPOSE":
            for tok in rest.split():
                clean_port = tok.split("/", 1)[0].strip()
                if clean_port and clean_port not in ports:
                    ports.append(clean_port)
        elif instr in ("ENV", "ARG"):
            for k in _extract_dockerfile_env_keys(rest, instr):
                if k not in env_keys:
                    env_keys.append(k)
                env_key_lines.append((k, lineno))

    return {
        "id": f"dockerfile:{rel}",
        "kind": "dockerfile",
        "name": posixpath.basename(rel),
        "file": rel,
        "build_context": posixpath.dirname(rel) or ".",
        "images": images,
        "ports": ports,
        "depends_on": stages,
        "env_keys": env_keys,
        "_env_key_lines": env_key_lines,
    }


def _parse_compose(rel: str, text: str) -> list[dict[str, Any]]:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return []
    if not isinstance(data, dict):
        return []
    services = data.get("services")
    if not isinstance(services, dict):
        return []
    compose_ns = posixpath.dirname(rel) or "default"
    out: list[dict[str, Any]] = []
    for svc_name, cfg in services.items():
        if not isinstance(cfg, dict):
            continue
        raw_img = cfg.get("image")
        images = [str(raw_img).strip()] if isinstance(raw_img, str) and raw_img.strip() else []
        raw_build = cfg.get("build")
        build_ctx: str | None = None
        if isinstance(raw_build, str):
            build_ctx = _normalize_rel_context(raw_build, base_dir=posixpath.dirname(rel))
        elif isinstance(raw_build, dict):
            build_ctx = _normalize_rel_context(raw_build.get("context"), base_dir=posixpath.dirname(rel))
        raw_ports = cfg.get("ports")
        ports = [str(p).strip() for p in raw_ports] if isinstance(raw_ports, list) else []
        raw_deps = cfg.get("depends_on")
        if isinstance(raw_deps, (list, dict)):
            depends = [str(d).strip() for d in raw_deps if str(d).strip()]
        else:
            depends = []
        env_keys = _extract_env_keys_from_block(cfg.get("environment"))
        out.append({
            "id": f"compose:{compose_ns}:{svc_name}",
            "kind": "compose_service",
            "name": str(svc_name),
            "namespace": compose_ns,
            "file": rel,
            "build_context": build_ctx,
            "images": images,
            "ports": ports,
            "depends_on": depends,
            "env_keys": env_keys,
        })
    return out


def _extract_k8s_workload_details(kind: str, spec: dict[str, Any]) -> tuple[list[str], list[str], list[str]]:
    images: list[str] = []
    ports: list[str] = []
    env_keys: list[str] = []
    tmpl = spec.get("template")
    if kind == "CronJob" and isinstance(spec.get("jobTemplate"), dict):
        jt_spec = spec["jobTemplate"].get("spec")
        tmpl = jt_spec.get("template") if isinstance(jt_spec, dict) else None
    pod_spec = tmpl.get("spec") if isinstance(tmpl, dict) else None
    if not isinstance(pod_spec, dict):
        return images, ports, env_keys
    for field_name in ("containers", "initContainers"):
        c_list = pod_spec.get(field_name)
        if not isinstance(c_list, list):
            continue
        for ctr in c_list:
            if not isinstance(ctr, dict):
                continue
            img = ctr.get("image")
            if isinstance(img, str) and img not in images:
                images.append(img)
            for p in ctr.get("ports") or ():
                if isinstance(p, dict) and p.get("containerPort") is not None:
                    ps = str(p["containerPort"])
                    if ps not in ports:
                        ports.append(ps)
            for e in ctr.get("env") or ():
                if isinstance(e, dict) and isinstance(e.get("name"), str):
                    k = e["name"].strip()
                    if k and k not in env_keys:
                        env_keys.append(k)
    return images, ports, env_keys


def _parse_k8s_yaml(rel: str, text: str) -> list[dict[str, Any]]:
    try:
        docs = list(yaml.safe_load_all(text))
    except yaml.YAMLError:
        return []
    out: list[dict[str, Any]] = []
    for doc in docs:
        if not isinstance(doc, dict) or "apiVersion" not in doc:
            continue
        kind = str(doc.get("kind") or "")
        # Tuyệt đối bỏ qua Secret để không bao giờ đọc giá trị bí mật
        if kind not in _K8S_ALLOWED_KINDS:
            continue
        raw_meta = doc.get("metadata")
        meta: dict[str, Any] = raw_meta if isinstance(raw_meta, dict) else {}
        res_name = str(meta.get("name") or posixpath.basename(rel))
        namespace = str(meta.get("namespace") or "default").strip() or "default"
        raw_spec = doc.get("spec")
        spec: dict[str, Any] = raw_spec if isinstance(raw_spec, dict) else {}
        images: list[str] = []
        ports: list[str] = []
        env_keys: list[str] = []

        if kind in _K8S_WORKLOAD_KINDS:
            images, ports, env_keys = _extract_k8s_workload_details(kind, spec)
        elif kind == "Service" and isinstance(spec.get("ports"), list):
            ports = [str(p["port"]) for p in spec["ports"] if isinstance(p, dict) and p.get("port") is not None]
        elif kind == "ConfigMap" and isinstance(doc.get("data"), dict):
            env_keys = [
                str(k).strip()
                for k in doc["data"]
                if _ENV_KEY_NAME_RE.fullmatch(str(k).strip())
            ]

        out.append({
            "id": f"k8s:{kind.lower()}:{namespace}:{res_name}",
            "kind": "k8s_resource",
            "resource_kind": kind,
            "name": res_name,
            "namespace": namespace,
            "file": rel,
            "images": images,
            "ports": ports,
            "depends_on": [],
            "env_keys": env_keys,
        })
    return out


def _normalize_triggers(raw_on: Any) -> list[str]:
    if isinstance(raw_on, str):
        return [raw_on]
    if isinstance(raw_on, list):
        return [str(x) for x in raw_on if isinstance(x, str)]
    if isinstance(raw_on, dict):
        return [str(k) for k in raw_on]
    return []


def _extract_shell_docker_builds(script_text: str) -> list[tuple[str, str | None, str | None, str]]:
    """Phân tích lệnh `docker build ... -t <image> <context>` thuần tĩnh (không thực thi)."""
    builds: list[tuple[str, str | None, str | None, str]] = []
    joined = _join_dockerfile_lines(script_text)
    for _, line in joined:
        if not _DOCKER_BUILD_CMD_RE.search(line):
            continue
        try:
            tokens = shlex.split(line)
        except ValueError:
            tokens = line.split()
        tags: list[str] = []
        context_arg: str | None = None
        idx = 0
        while idx < len(tokens):
            tok = tokens[idx]
            if tok in ("-t", "--tag") and idx + 1 < len(tokens):
                tags.append(tokens[idx + 1])
                idx += 2
                continue
            if tok.startswith("--tag="):
                tags.append(tok.split("=", 1)[1])
            elif tok in ("-f", "--file", "--build-arg", "--target", "--platform", "--output", "-o") and idx + 1 < len(tokens):
                idx += 2
                continue
            elif tok.startswith("-"):
                pass
            elif tok not in ("docker", "podman", "nerdctl", "buildah", "buildx", "build"):
                context_arg = tok
            idx += 1
        norm_ctx = _normalize_rel_context(context_arg) or "."
        for raw_tag in tags:
            parsed = _split_image_ref(raw_tag)
            if parsed is not None:
                builds.append((parsed[0], parsed[1], parsed[2], norm_ctx))
    return builds


def _extract_step_ci_builds(step: dict[str, Any], rel: str, job_id: str) -> list[dict[str, Any]]:
    builds: list[dict[str, Any]] = []
    uses_val = str(step.get("uses") or "")
    with_cfg = step.get("with")
    if "build-push-action" in uses_val.lower() and isinstance(with_cfg, dict):
        ctx = _normalize_rel_context(with_cfg.get("context") if isinstance(with_cfg.get("context"), str) else ".") or "."
        raw_tags = with_cfg.get("tags")
        tag_items: list[str] = []
        if isinstance(raw_tags, str):
            tag_items = [p.strip() for part in raw_tags.splitlines() for p in part.split(",") if p.strip()]
        elif isinstance(raw_tags, list):
            tag_items = [str(t).strip() for t in raw_tags if str(t).strip()]
        for raw_tag in tag_items:
            parsed = _split_image_ref(raw_tag)
            if parsed is not None:
                builds.append({
                    "image": parsed[0],
                    "tag": parsed[1],
                    "digest": parsed[2],
                    "build_context": ctx,
                    "workflow_file": rel,
                    "workflow_job": job_id,
                    "origin": "ci_workflow",
                })

    run_val = step.get("run")
    if isinstance(run_val, str) and run_val.strip():
        for img, tag, dig, ctx in _extract_shell_docker_builds(run_val):
            builds.append({
                "image": img,
                "tag": tag,
                "digest": dig,
                "build_context": ctx,
                "workflow_file": rel,
                "workflow_job": job_id,
                "origin": "ci_workflow",
            })
    return builds


def _find_yaml_key_line(lines: list[str], key: str, *, start: int = 0) -> int | None:
    pat = re.compile(rf"^\s*{re.escape(key)}\s*:")
    for idx in range(start, len(lines)):
        if pat.match(lines[idx]):
            return idx + 1
    return None


def _find_yaml_step_lines(lines: list[str], job_line: int | None) -> list[int]:
    """Trích số dòng 1-based của từng phần tử `- ...` trong block `steps:` của một job GitHub Actions."""
    if not job_line or job_line < 1 or job_line > len(lines):
        return []
    job_raw = lines[job_line - 1]
    job_indent = len(job_raw) - len(job_raw.lstrip())
    steps_indent: int | None = None
    item_indent: int | None = None
    step_lines: list[int] = []
    for idx in range(job_line, len(lines)):
        raw = lines[idx]
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip())
        if indent <= job_indent:
            break
        if steps_indent is None:
            if stripped == "steps:" or stripped.startswith("steps:"):
                steps_indent = indent
            continue
        if indent <= steps_indent:
            break
        if stripped.startswith("- ") or stripped == "-":
            if item_indent is None:
                item_indent = indent
            if indent == item_indent:
                step_lines.append(idx + 1)
    return step_lines


def _parse_github_workflow(rel: str, text: str) -> dict[str, Any] | None:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(data, dict):
        return None
    lines = text.splitlines()
    raw_on = data["on"] if "on" in data else data.get(True)
    triggers = _normalize_triggers(raw_on)
    top_env = _extract_env_keys_from_block(data.get("env"))
    jobs_out: list[dict[str, Any]] = []
    ci_builds: list[dict[str, Any]] = []
    raw_jobs = data.get("jobs")
    if isinstance(raw_jobs, dict):
        for job_id, job_cfg in raw_jobs.items():
            if not isinstance(job_cfg, dict):
                continue
            needs_raw = job_cfg.get("needs")
            if isinstance(needs_raw, str):
                needs = [needs_raw]
            elif isinstance(needs_raw, list):
                needs = [str(n) for n in needs_raw]
            else:
                needs = []
            job_env = _extract_env_keys_from_block(job_cfg.get("env"))
            job_line = _find_yaml_key_line(lines, str(job_id))
            step_line_nums = _find_yaml_step_lines(lines, job_line)
            steps_out: list[dict[str, Any]] = []
            raw_steps = job_cfg.get("steps")
            if isinstance(raw_steps, list):
                for idx, step in enumerate(raw_steps):
                    if not isinstance(step, dict):
                        continue
                    step_env = _extract_env_keys_from_block(step.get("env"))
                    for k in step_env:
                        if k not in job_env:
                            job_env.append(k)
                    step_name = str(step.get("name") or step.get("uses") or f"step-{idx + 1}")
                    uses_val = str(step["uses"]) if isinstance(step.get("uses"), str) else None
                    has_run = bool(step.get("run"))
                    ci_builds.extend(_extract_step_ci_builds(step, rel, str(job_id)))
                    step_ln = step_line_nums[idx] if idx < len(step_line_nums) else job_line
                    steps_out.append({
                        "id": f"{job_id}:step:{idx + 1}",
                        "name": step_name,
                        "job": str(job_id),
                        "uses": uses_val,
                        "has_run": has_run,
                        "uses_or_run": uses_val or ("run" if has_run else None),
                        "line": step_ln,
                    })
            jobs_out.append({
                "id": str(job_id),
                "name": str(job_cfg.get("name") or job_id),
                "runs_on": str(job_cfg.get("runs-on") or ""),
                "needs": needs,
                "env_keys": job_env,
                "steps": steps_out,
                "line": job_line,
            })

    all_env = list(top_env)
    for j in jobs_out:
        for k in j["env_keys"]:
            if k not in all_env:
                all_env.append(k)

    return {
        "id": f"ci:github_actions:{rel}",
        "provider": "github_actions",
        "name": str(data.get("name") or posixpath.basename(rel)),
        "file": rel,
        "triggers": triggers,
        "stages": [j["id"] for j in jobs_out],
        "jobs": jobs_out,
        "env_keys": all_env,
        "_ci_builds": ci_builds,
    }


def _parse_gitlab_ci(rel: str, text: str) -> dict[str, Any] | None:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(data, dict):
        return None
    lines = text.splitlines()
    stages = [str(s) for s in data.get("stages", [])] if isinstance(data.get("stages"), list) else []
    top_env = _extract_env_keys_from_block(data.get("variables"))
    jobs_out: list[dict[str, Any]] = []
    ci_builds: list[dict[str, Any]] = []
    for key, val in data.items():
        if str(key) in _GITLAB_RESERVED_TOP_KEYS or str(key).startswith("."):
            continue
        if not isinstance(val, dict):
            continue
        job_env = _extract_env_keys_from_block(val.get("variables"))
        raw_needs = val.get("needs")
        needs = [str(n) for n in raw_needs] if isinstance(raw_needs, list) else []
        script_val = val.get("script")
        script_lines = script_val if isinstance(script_val, list) else ([script_val] if isinstance(script_val, str) else [])
        for sl in script_lines:
            if isinstance(sl, str):
                for img, tag, dig, ctx in _extract_shell_docker_builds(sl):
                    ci_builds.append({
                        "image": img,
                        "tag": tag,
                        "digest": dig,
                        "build_context": ctx,
                        "workflow_file": rel,
                        "workflow_job": str(key),
                        "origin": "ci_workflow",
                    })
        job_line = _find_yaml_key_line(lines, str(key))
        steps_count = len(script_lines)
        stage_name = str(val.get("stage") or "test")
        jobs_out.append({
            "id": str(key),
            "name": str(key),
            "stage": stage_name,
            "image": str(val["image"]) if isinstance(val.get("image"), str) else "",
            "needs": needs,
            "env_keys": job_env,
            "steps": [
                {
                    "id": f"{key}:step:{i + 1}",
                    "name": f"script-{i + 1}",
                    "job": str(key),
                    "stage": stage_name,
                    "uses": None,
                    "has_run": True,
                    "uses_or_run": "script",
                    "line": job_line,
                }
                for i in range(steps_count)
            ],
            "line": job_line,
        })

    all_env = list(top_env)
    for j in jobs_out:
        for k in j["env_keys"]:
            if k not in all_env:
                all_env.append(k)

    return {
        "id": f"ci:gitlab_ci:{rel}",
        "provider": "gitlab_ci",
        "name": "GitLab CI",
        "file": rel,
        "triggers": [],
        "stages": stages or list(dict.fromkeys(j["stage"] for j in jobs_out)),
        "jobs": jobs_out,
        "env_keys": all_env,
        "_ci_builds": ci_builds,
    }


def _resolve_dotted_key(data: Any, dotted: str) -> bool:
    cur = data
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return False
        cur = cur[part]
    return True


def _get_dotted_str(data: Any, dotted: str) -> str | None:
    cur = data
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return str(cur).strip() if isinstance(cur, (str, int, float)) and str(cur).strip() else None


def _parse_single_helm_template(
    tmpl_rel: str,
    txt: str,
    chart_dirs: dict[str, dict[str, Any]],
    values_by_dir: dict[str, tuple[str, dict[str, Any]]],
) -> tuple[list[dict[str, Any]], dict[str, Any] | None, list[dict[str, Any]]]:
    parts = tmpl_rel.split("/")
    tmpl_idx = parts.index("templates") if "templates" in parts else len(parts) - 1
    cdir = "/".join(parts[:tmpl_idx])
    values_entry = values_by_dir.get(cdir)
    values_file = values_entry[0] if values_entry else (f"{cdir}/values.yaml" if cdir else "values.yaml")
    values_data = values_entry[1] if values_entry else {}

    links: list[dict[str, Any]] = []
    for lineno, line in enumerate(txt.splitlines(), start=1):
        for m in _HELM_VALUES_REF_RE.finditer(line):
            vkey = m.group(1)
            resolved = vkey if (values_entry and _resolve_dotted_key(values_data, vkey)) else None
            links.append({
                "chart_path": cdir or ".",
                "template_file": tmpl_rel,
                "values_file": values_file,
                "value_key": vkey,
                "line": lineno,
                "resolved_key": resolved,
            })

    kind_m = re.search(r"(?m)^\s*kind\s*:\s*([A-Za-z0-9_]+)", txt)
    kind = kind_m.group(1) if kind_m else ""
    if kind == "Secret" or kind not in _K8S_ALLOWED_KINDS:
        return links, None, []

    name_m = re.search(r"(?m)^\s*name\s*:\s*['\"]?([^\s'\"]+)", txt)
    ns_m = re.search(r"(?m)^\s*namespace\s*:\s*['\"]?([^\s'\"]+)", txt)
    chart_name = chart_dirs.get(cdir, {}).get("chart_name")
    raw_name = name_m.group(1) if name_m else (chart_name or posixpath.basename(tmpl_rel))
    if "{{" in raw_name:
        raw_name = _get_dotted_str(values_data, "nameOverride") or chart_name or posixpath.basename(cdir or "release")
    raw_ns = ns_m.group(1) if ns_m else "default"
    if "{{" in raw_ns:
        ns_val_match = _HELM_VALUES_REF_RE.search(raw_ns)
        raw_ns = (_get_dotted_str(values_data, ns_val_match.group(1)) if ns_val_match else None) or "default"

    is_workload = kind in _K8S_WORKLOAD_KINDS
    images: list[str] = []
    ports: list[str] = []
    env_keys: list[str] = []
    env_refs: list[dict[str, Any]] = []

    if is_workload:
        repo_val = _get_dotted_str(values_data, "image.repository")
        tag_val = _get_dotted_str(values_data, "image.tag")
        has_pod_include = bool(re.search(r'include\s+"[^"]*(?:pod|container|image|template)', txt, re.IGNORECASE))
        if repo_val and (".Values.image" in txt or has_pod_include):
            images.append(f"{repo_val}:{tag_val}" if tag_val else repo_val)
        else:
            images.extend(
                cand for img_m in re.finditer(r"(?m)^\s*image\s*:\s*['\"]?([^\s'\"#]+)", txt)
                if "{{" not in (cand := img_m.group(1))
            )
        env_keys = list(dict.fromkeys(
            env_m.group(1)
            for env_m in re.finditer(r"(?m)^\s*-\s*name\s*:\s*([A-Z_][A-Z0-9_]{1,100})\b", txt)
        ))
        for k in _extract_env_keys_from_block(values_data.get("env")):
            if _ENV_KEY_NAME_RE.fullmatch(k) and k not in env_keys:
                env_keys.append(k)
                env_refs.append({
                    "key": k,
                    "source_file": values_file,
                    "line": None,
                    "source_kind": "helm_values",
                })
    if kind in (_K8S_WORKLOAD_KINDS | {"Service"}):
        for pm in re.finditer(r"(?m)^\s*(?:-\s*)?(?:containerPort|port)\s*:\s*([^\n#]+)", txt):
            raw_p = pm.group(1).strip().strip("'\"")
            if "{{" in raw_p:
                vref = _HELM_VALUES_REF_RE.search(raw_p)
                resolved_p = _get_dotted_str(values_data, vref.group(1)) if vref else None
                if resolved_p and resolved_p.isdigit() and resolved_p not in ports:
                    ports.append(resolved_p)
            elif raw_p.isdigit() and raw_p not in ports:
                ports.append(raw_p)

    ctr = {
        "id": f"k8s:{kind.lower()}:{raw_ns}:{raw_name}",
        "kind": "k8s_resource",
        "resource_kind": kind,
        "name": str(raw_name),
        "namespace": str(raw_ns),
        "file": tmpl_rel,
        "images": images,
        "ports": ports,
        "depends_on": [],
        "env_keys": env_keys,
    }
    return links, ctr, env_refs


def _parse_helm_charts(
    root_path: Path,
    buckets: dict[str, list[str]],
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, str | None | int]]]:
    """Quét Helm `Chart.yaml` + `values*.yaml` + `templates/` → `HelmValuesLink` & K8s workload an toàn."""
    chart_dirs: dict[str, dict[str, Any]] = {}
    for rel in sorted(buckets["helm_charts"]):
        txt = _safe_read_text(root_path, rel, max_bytes=MAX_INFRA_FILE_BYTES, keep_file=keep_file)
        if txt is None:
            continue
        try:
            meta = yaml.safe_load(txt)
        except yaml.YAMLError:
            meta = {}
        cdir = posixpath.dirname(rel)
        chart_dirs[cdir] = {"chart_name": str(meta.get("name")) if isinstance(meta, dict) and meta.get("name") else None}

    values_by_dir: dict[str, tuple[str, dict[str, Any]]] = {}
    for rel in sorted(buckets["helm_values"]):
        txt = _safe_read_text(root_path, rel, max_bytes=MAX_INFRA_FILE_BYTES, keep_file=keep_file)
        if txt is None:
            continue
        try:
            loaded = yaml.safe_load(txt)
        except yaml.YAMLError:
            loaded = {}
        if not isinstance(loaded, dict):
            loaded = {}
        vdir = posixpath.dirname(rel)
        base = posixpath.basename(rel).lower()
        if vdir not in values_by_dir or base in ("values.yaml", "values.yml"):
            values_by_dir[vdir] = (rel, loaded)
        if vdir not in chart_dirs:
            chart_dirs[vdir] = {"chart_name": None}

    helm_links: list[dict[str, Any]] = []
    helm_containers: list[dict[str, Any]] = []
    helm_env_refs: list[dict[str, Any]] = []
    for tmpl_rel in sorted(buckets["helm_templates"]):
        txt = _safe_read_text(root_path, tmpl_rel, max_bytes=MAX_INFRA_FILE_BYTES, keep_file=keep_file)
        if txt is None:
            continue
        links, ctr, refs = _parse_single_helm_template(tmpl_rel, txt, chart_dirs, values_by_dir)
        helm_links.extend(links)
        if ctr is not None:
            helm_containers.append(ctr)
        helm_env_refs.extend(refs)

    return helm_links, helm_containers, helm_env_refs, []


def _parse_oci_manifest_json(rel: str, text: str) -> list[dict[str, Any]]:
    try:
        data = json.loads(text)
    except ValueError:
        return []
    if not isinstance(data, dict):
        return []
    media = str(data.get("mediaType") or "")
    if "artifactType" not in data and "subject" not in data and "oci" not in media.lower() and "docker.distribution" not in media.lower():
        return []

    raw_manifests = data.get("manifests")
    items: list[Any] = raw_manifests if isinstance(raw_manifests, list) else [data]
    out: list[dict[str, Any]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        art_type = entry.get("artifactType")
        raw_cfg = entry.get("config")
        if not isinstance(art_type, str) and isinstance(raw_cfg, dict):
            cfg_mt = raw_cfg.get("mediaType")
            art_type = cfg_mt if isinstance(cfg_mt, str) else None
        raw_subj = entry.get("subject")
        subject: str | None = None
        if isinstance(raw_subj, dict) and isinstance(raw_subj.get("digest"), str):
            subject = raw_subj["digest"]
        elif isinstance(raw_subj, str) and raw_subj.strip():
            subject = raw_subj.strip()
        digest = entry.get("digest") if isinstance(entry.get("digest"), str) else None
        raw_ann = entry.get("annotations")
        ann: dict[str, Any] = raw_ann if isinstance(raw_ann, dict) else {}
        ref_raw = ann.get("org.opencontainers.image.ref.name") or ann.get("org.opencontainers.image.title")
        parsed = _split_image_ref(str(ref_raw)) if isinstance(ref_raw, str) else None
        out.append({
            "image": parsed[0] if parsed else posixpath.basename(rel),
            "tag": parsed[1] if parsed else None,
            "digest": digest or (parsed[2] if parsed else None),
            "artifact_type": art_type if isinstance(art_type, str) else None,
            "subject": subject,
            "build_context": posixpath.dirname(rel) or ".",
            "workflow_file": None,
            "workflow_job": None,
            "namespace": None,
            "workload_name": None,
            "origin": "manifest",
        })
    return out


def _parse_iac_tf(rel: str, text: str) -> tuple[list[tuple[str, int]], list[dict[str, Any]]]:
    """Quét tệp Terraform `.tf` thuần tĩnh (chỉ tên biến/env key và image, không giá trị)."""
    env_keys: list[tuple[str, int]] = []
    artifacts: list[dict[str, Any]] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        m_var = re.match(r"""^\s*variable\s+['"]([A-Za-z_][A-Za-z0-9_]*)['"]""", line)
        if m_var:
            k = m_var.group(1).upper()
            if _ENV_KEY_NAME_RE.fullmatch(k):
                env_keys.append((k, lineno))
        m_img = re.match(r"""^\s*image\s*=\s*['"]([^'"]+)['"]""", line)
        if m_img:
            parsed = _split_image_ref(m_img.group(1))
            if parsed is not None:
                artifacts.append({
                    "image": parsed[0],
                    "tag": parsed[1],
                    "digest": parsed[2],
                    "artifact_type": None,
                    "subject": None,
                    "build_context": posixpath.dirname(rel) or ".",
                    "workflow_file": None,
                    "workflow_job": None,
                    "namespace": None,
                    "workload_name": None,
                    "origin": "manifest",
                })
    return env_keys, artifacts


def _collect_env_usages_from_graph(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, set[tuple[str, int]]]:
    usages: dict[str, set[tuple[str, int]]] = defaultdict(set)
    conn = store.conn

    rows = conn.execute(
        "SELECT nk.ten_day_du AS key_name, ts.duong_dan_tuong_doi AS src_file, c.dong_bang_chung AS line"
        " FROM nut nk"
        " JOIN canh c ON c.ma_nut_dich = nk.ma_nut"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE nk.loai_nut = ? AND c.loai_canh = 'REFERENCES' AND coalesce(ts.la_kiem_thu, 0) = 0",
        (NodeKind.CONFIG_KEY.value,),
    ).fetchall()
    for r in rows:
        src_file = str(r["src_file"])
        if src_file == EXTERNAL_FILE or "://" in src_file or _is_forbidden_env_path(src_file) or _is_test_path(src_file):
            continue
        if keep_file is not None and not keep_file(src_file):
            continue
        key = str(r["key_name"]).strip()
        if _ENV_KEY_NAME_RE.fullmatch(key):
            usages[key].add((src_file, int(r["line"] or 1)))

    tep_rows = conn.execute(
        "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep WHERE coalesce(la_kiem_thu, 0) = 0 ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for r in tep_rows:
        rel = str(r["duong_dan_tuong_doi"])
        lang = str(r["ngon_ngu"]).lower()
        if rel == EXTERNAL_FILE or "://" in rel or _is_forbidden_env_path(rel) or _is_test_path(rel):
            continue
        if lang in _DOC_OR_ASSET_LANGS or posixpath.splitext(rel)[1].lower() in _DOC_OR_ASSET_EXTS:
            continue
        text = _safe_read_text(root, rel, max_bytes=MAX_CODE_SCAN_BYTES, keep_file=keep_file)
        if not text:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped_ln = line.lstrip()
            if stripped_ln.startswith(("#", "//", "/*", "*")):
                continue
            for pat in _ENV_USAGE_PATTERNS:
                for m in pat.finditer(line):
                    usages[m.group(1)].add((rel, lineno))

    return usages


def _image_matches(
    a_img: str,
    a_tag: str | None,
    a_dig: str | None,
    b_img: str,
    b_tag: str | None,
    b_dig: str | None,
) -> bool:
    if a_dig and b_dig:
        return a_dig == b_dig
    if a_img.lower() != b_img.lower():
        return False
    if a_tag is not None or b_tag is not None:
        return (a_tag or "latest") == (b_tag or "latest")
    return True


def _link_oci_artifacts(
    containers: list[dict[str, Any]],
    ci_builds: list[dict[str, Any]],
    direct_oci: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = list(direct_oci)
    matched_ci_indices: set[int] = set()

    for ctr in containers:
        kind = ctr.get("kind")
        if kind not in ("compose_service", "k8s_resource"):
            continue
        ns = ctr.get("namespace") or "default"
        wl_name = ctr.get("name")
        ctr_ctx = ctr.get("build_context")
        for raw_img in ctr.get("images") or ():
            parsed = _split_image_ref(raw_img)
            if parsed is None:
                continue
            img, tag, dig = parsed
            ci_hit: dict[str, Any] | None = None
            for idx, b in enumerate(ci_builds):
                if _image_matches(img, tag, dig, b["image"], b["tag"], b["digest"]):
                    ci_hit = b
                    matched_ci_indices.add(idx)
                    break
            artifacts.append({
                "image": img,
                "tag": tag,
                "digest": dig,
                "artifact_type": None,
                "subject": None,
                "build_context": (ci_hit["build_context"] if ci_hit else ctr_ctx),
                "workflow_file": ci_hit["workflow_file"] if ci_hit else None,
                "workflow_job": ci_hit["workflow_job"] if ci_hit else None,
                "namespace": ns,
                "workload_name": wl_name,
                "origin": "manifest",
            })

    for idx, b in enumerate(ci_builds):
        if idx in matched_ci_indices:
            continue
        artifacts.append({
            "image": b["image"],
            "tag": b["tag"],
            "digest": b["digest"],
            "artifact_type": None,
            "subject": None,
            "build_context": b["build_context"],
            "workflow_file": b["workflow_file"],
            "workflow_job": b["workflow_job"],
            "namespace": None,
            "workload_name": None,
            "origin": "ci_workflow",
        })

    return artifacts


def _merge_helm_scan_results(
    root_path: Path,
    buckets: dict[str, list[str]],
    keep_file: Callable[[str], bool] | None,
    containers: list[dict[str, Any]],
    files_detected: list[str],
    infra_files_by_key: dict[str, set[str]],
    raw_env_refs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    helm_links, helm_containers, helm_env_refs, _ = _parse_helm_charts(root_path, buckets, keep_file)
    for hc in helm_containers:
        containers.append(hc)
        files_detected.append(hc["file"])
        for k in hc.get("env_keys") or ():
            infra_files_by_key[k].add(hc["file"])
            raw_env_refs.append({
                "key": k,
                "source_file": hc["file"],
                "line": None,
                "source_kind": "helm_values",
            })
    for hr in helm_env_refs:
        infra_files_by_key[hr["key"]].add(hr["source_file"])
        raw_env_refs.append(hr)
    return helm_links


def _scan_env_examples(
    bucket_items: list[tuple[str, str]],
    example_files_by_key: dict[str, set[str]],
    raw_env_refs: list[dict[str, Any]],
) -> None:
    for rel, text in bucket_items:
        for lineno, line in enumerate(text.splitlines(), start=1):
            m = _ENV_KEY_LINE_RE.match(line)
            if m:
                key = m.group(1)
                example_files_by_key[key].add(rel)
                raw_env_refs.append({"key": key, "source_file": rel, "line": lineno, "source_kind": "env_example"})


def _scan_iac_and_oci(
    read_bucket: Callable[..., list[tuple[str, str]]],
    direct_oci: list[dict[str, Any]],
    files_detected: list[str],
    infra_files_by_key: dict[str, set[str]],
    raw_env_refs: list[dict[str, Any]],
) -> None:
    for rel, text in read_bucket("oci_manifests", track_detected=False):
        oci_items = _parse_oci_manifest_json(rel, text)
        if oci_items:
            files_detected.append(rel)
            direct_oci.extend(oci_items)
    for rel, text in read_bucket("iac_tf"):
        tf_keys, tf_arts = _parse_iac_tf(rel, text)
        direct_oci.extend(tf_arts)
        for k, ln in tf_keys:
            infra_files_by_key[k].add(rel)
            raw_env_refs.append({"key": k, "source_file": rel, "line": ln, "source_kind": "iac"})


def _scan_infra_artifacts(
    root_path: Path,
    buckets: dict[str, list[str]],
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    containers: list[dict[str, Any]] = []
    pipelines: list[dict[str, Any]] = []
    ci_builds: list[dict[str, Any]] = []
    direct_oci: list[dict[str, Any]] = []
    example_files_by_key: dict[str, set[str]] = defaultdict(set)
    infra_files_by_key: dict[str, set[str]] = defaultdict(set)
    raw_env_refs: list[dict[str, Any]] = []
    files_detected: list[str] = []

    def read_bucket(name: str, *, track_detected: bool = True) -> list[tuple[str, str]]:
        out: list[tuple[str, str]] = []
        for rel in sorted(buckets[name]):
            txt = _safe_read_text(root_path, rel, max_bytes=MAX_INFRA_FILE_BYTES, keep_file=keep_file)
            if txt is not None:
                if track_detected:
                    files_detected.append(rel)
                out.append((rel, txt))
        return out

    def record_item(
        target_list: list[dict[str, Any]],
        rel: str,
        item: dict[str, Any],
        source_kind: str,
    ) -> None:
        key_lines = dict(item.pop("_env_key_lines", []))
        ci_builds.extend(item.pop("_ci_builds", []))
        target_list.append(item)
        for k in item.get("env_keys") or ():
            infra_files_by_key[k].add(rel)
            raw_env_refs.append({"key": k, "source_file": rel, "line": key_lines.get(k), "source_kind": source_kind})

    _scan_env_examples(read_bucket("env_examples"), example_files_by_key, raw_env_refs)

    for rel, text in read_bucket("dockerfiles"):
        record_item(containers, rel, _parse_dockerfile(rel, text), "compose")
    for rel, text in read_bucket("composes"):
        for item in _parse_compose(rel, text):
            record_item(containers, rel, item, "compose")
    for rel, text in read_bucket("yaml_other", track_detected=False):
        k8s_items = _parse_k8s_yaml(rel, text)
        if k8s_items:
            files_detected.append(rel)
            for item in k8s_items:
                record_item(containers, rel, item, "k8s")
    for rel, text in read_bucket("workflows"):
        if (wf := _parse_github_workflow(rel, text)) is not None:
            record_item(pipelines, rel, wf, "ci_workflow")
    for rel, text in read_bucket("gitlab_ci"):
        if (gl := _parse_gitlab_ci(rel, text)) is not None:
            record_item(pipelines, rel, gl, "ci_workflow")
    _scan_iac_and_oci(read_bucket, direct_oci, files_detected, infra_files_by_key, raw_env_refs)

    helm_links = _merge_helm_scan_results(
        root_path, buckets, keep_file, containers, files_detected, infra_files_by_key, raw_env_refs
    )
    oci_artifacts = _link_oci_artifacts(containers, ci_builds, direct_oci)

    return {
        "containers": containers,
        "pipelines": pipelines,
        "example_files_by_key": example_files_by_key,
        "infra_files_by_key": infra_files_by_key,
        "raw_env_refs": raw_env_refs,
        "helm_values_links": helm_links,
        "oci_artifacts": oci_artifacts,
        "files_detected": sorted(set(files_detected)),
    }


def _build_infra_evidence(
    containers: list[dict[str, Any]],
    pipelines: list[dict[str, Any]],
    env_vars: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    evidence: list[dict[str, Any]] = [
        {"file": c["file"], "line": 1, "label": f"{c['kind']}: {c['name']}"}
        for c in containers[:4]
    ]
    for p in pipelines[:3]:
        if len(evidence) >= _MAX_EVIDENCE:
            break
        evidence.append({"file": p["file"], "line": 1, "label": f"{p['provider']}: {p['name']}"})
    for ev_var in env_vars:
        if len(evidence) >= _MAX_EVIDENCE:
            break
        if ev_var["used_in"]:
            pt = ev_var["used_in"][0]
            evidence.append({"file": pt["file"], "line": pt["line"], "label": f"env {ev_var['key']}"})
    return evidence


def _resolve_entry_node_for_context(
    store: GraphStore,
    build_context: str | None,
    keep_file: Callable[[str], bool] | None,
) -> str | None:
    if not build_context or build_context == ".":
        return None
    prefix = build_context.strip("./")
    if not prefix:
        return None
    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, t.duong_dan_tuong_doi AS rel"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi LIKE ? OR t.duong_dan_tuong_doi = ?"
        " ORDER BY CASE n.loai_nut WHEN 'route' THEN 0 WHEN 'function' THEN 1 WHEN 'class' THEN 2 WHEN 'file' THEN 3 ELSE 4 END, t.duong_dan_tuong_doi, n.dong_bat_dau",
        (f"{prefix}/%", prefix),
    ).fetchall()
    for r in rows:
        rel = str(r["rel"])
        if keep_file is not None and not keep_file(rel):
            continue
        return str(r["id_nut"])
    return None


def _build_env_refs(
    raw_env_refs: list[dict[str, Any]],
    usages: dict[str, set[tuple[str, int]]],
    example_files_by_key: dict[str, set[str]],
) -> list[dict[str, Any]]:
    combined = list(raw_env_refs)
    for key, pts in usages.items():
        for rel, ln in pts:
            combined.append({
                "key": key,
                "source_file": rel,
                "line": ln,
                "source_kind": "code",
            })
    seen: set[tuple[str, str, int | None, str]] = set()
    out: list[dict[str, Any]] = []
    for ref in combined:
        tup = (ref["key"], ref["source_file"], ref["line"], ref["source_kind"])
        if tup in seen:
            continue
        seen.add(tup)
        out.append({
            "key": ref["key"],
            "source_file": ref["source_file"],
            "line": ref["line"],
            "source_kind": ref["source_kind"],
            "defined_in_example": len(example_files_by_key.get(ref["key"], set())) > 0,
            "value_redacted": True,
        })
    out.sort(key=lambda r: (r["key"], r["source_file"], r["line"] or 0, r["source_kind"]))
    return out


def build_deployment_view(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Trả `InfraDeploymentView` truy ngược từ workload/namespace về CI workflow và điểm vào mã (E05)."""
    del lang
    root_path = Path(root)
    buckets = _discover_infra_candidates(root_path)
    scanned = _scan_infra_artifacts(root_path, buckets, keep_file)
    usages = _collect_env_usages_from_graph(store, root_path, keep_file)
    env_refs = _build_env_refs(scanned["raw_env_refs"], usages, scanned["example_files_by_key"])

    art_by_wl: dict[tuple[str, str], dict[str, Any]] = {}
    for art in scanned["oci_artifacts"]:
        if art.get("workload_name"):
            key = (str(art.get("namespace") or "default"), str(art["workload_name"]))
            art_by_wl.setdefault(key, art)

    entry_traces: list[dict[str, Any]] = []
    for ctr in scanned["containers"]:
        if ctr["kind"] not in ("compose_service", "k8s_resource"):
            continue
        ns = str(ctr.get("namespace") or "default")
        wl_name = str(ctr["name"])
        art = art_by_wl.get((ns, wl_name))
        bctx = (art.get("build_context") if art else None) or ctr.get("build_context")
        wf_file = art.get("workflow_file") if art else None
        entry_node = _resolve_entry_node_for_context(store, bctx, keep_file)
        entry_traces.append({
            "workload_id": ctr["id"],
            "namespace": ns,
            "workflow_file": wf_file,
            "entry_node_id": entry_node,
            "provenance": "declared",
        })

    return {
        "artifacts": scanned["oci_artifacts"],
        "helm_links": scanned["helm_values_links"],
        "env_refs": env_refs,
        "entry_traces": entry_traces,
        "security_note": _SECURITY_NOTE,
    }


def build_infra_config(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Quét cấu trúc hạ tầng, pipeline CI/CD và bảng biến môi trường (0 lộ giá trị bí mật)."""
    del lang
    root_path = Path(root)
    buckets = _discover_infra_candidates(root_path)
    scanned = _scan_infra_artifacts(root_path, buckets, keep_file)
    containers: list[dict[str, Any]] = scanned["containers"]
    pipelines: list[dict[str, Any]] = scanned["pipelines"]
    example_files_by_key: dict[str, set[str]] = scanned["example_files_by_key"]
    infra_files_by_key: dict[str, set[str]] = scanned["infra_files_by_key"]

    usages = _collect_env_usages_from_graph(store, root_path, keep_file)
    all_keys = sorted(set(example_files_by_key) | set(infra_files_by_key) | set(usages))

    env_vars: list[dict[str, Any]] = []
    missing_example_keys = 0
    for key in all_keys:
        ex_files = sorted(example_files_by_key.get(key, set()))
        inf_files = sorted(infra_files_by_key.get(key, set()))
        used_pts = sorted(usages.get(key, set()))
        defined_in_example = len(ex_files) > 0
        missing_in_example = (not defined_in_example) and len(used_pts) > 0
        if missing_in_example:
            missing_example_keys += 1
        env_vars.append({
            "key": key,
            "defined_in_example": defined_in_example,
            "example_files": ex_files,
            "declared_in_infra": inf_files,
            "used_in": [{"file": f, "line": ln} for f, ln in used_pts],
            "missing_in_example": missing_in_example,
            "confidence": "EXTRACTED" if (defined_in_example or used_pts) else "INFERRED",
        })

    env_refs = _build_env_refs(scanned["raw_env_refs"], usages, example_files_by_key)

    return {
        "containers": containers,
        "pipelines": pipelines,
        "env_vars": env_vars,
        "env_refs": env_refs,
        "helm_values_links": scanned["helm_values_links"],
        "oci_artifacts": scanned["oci_artifacts"],
        "files_detected": scanned["files_detected"],
        "security_note": _SECURITY_NOTE,
        "stats": {
            "dockerfiles": sum(1 for c in containers if c["kind"] == "dockerfile"),
            "compose_services": sum(1 for c in containers if c["kind"] == "compose_service"),
            "k8s_resources": sum(1 for c in containers if c["kind"] == "k8s_resource"),
            "ci_pipelines": len(pipelines),
            "env_keys": len(env_vars),
            "missing_example_keys": missing_example_keys,
        },
        "confidence": "EXTRACTED" if (containers or pipelines or env_vars) else "INFERRED",
        "evidence": _build_infra_evidence(containers, pipelines, env_vars),
    }
