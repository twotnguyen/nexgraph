"""Phân tích Hạ tầng, Pipeline CI/CD và Cấu hình biến môi trường (100% offline, bảo vệ bí mật tuyệt đối).

Quy tắc bảo mật cứng:
- TUYỆT ĐỐI không mở hoặc đọc `.env`, `.env.local`, `.env.development`, `.env.production`, `.env.staging`, `.env.test`
  hay bất kỳ tệp `.env.*` thật nào. Chỉ đọc `.env.example`, `.env.sample`, `.env.template` (chỉ trích tên khoá).
- Với `Dockerfile*`, `docker-compose*.yml`, K8s YAML, GitHub Actions, GitLab CI: CHỈ trích tên khoá biến môi trường,
  TUYỆT ĐỐI không trích hay lưu giá trị chuỗi đi kèm.
"""
from __future__ import annotations

import os
import posixpath
import re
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
_MAX_SCAN_DEPTH = 4
_MAX_INFRA_FILES = 128
_MAX_EVIDENCE = 12

_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", ".venv", "venv", "node_modules", "dist", "build",
    "out", "target", "__pycache__", ".dart_tool", ".mypy_cache", ".pytest_cache",
})

_ALLOWED_ENV_EXAMPLE_RE = re.compile(
    r"^\.env(?:\.[a-z0-9_-]+)?\.(?:example|sample|template)$",
    re.IGNORECASE,
)
_ENV_KEY_LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Z_][A-Z0-9_]{1,100})\s*=")
_ENV_KEY_NAME_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,100}$")

_DOCKERFILE_RE = re.compile(r"^dockerfile(?:\..+)?$", re.IGNORECASE)
_COMPOSE_RE = re.compile(r"^(?:docker-)?compose(?:\.[a-z0-9_-]+)?\.ya?ml$", re.IGNORECASE)
_YAML_EXT_RE = re.compile(r"\.ya?ml$", re.IGNORECASE)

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
    re.compile(r"""\bstd::env::var\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bString\.fromEnvironment\s*\(\s*['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
    re.compile(r"""\bENV\s*(?:\[\s*|\.fetch\s*\(\s*)['"]([A-Z_][A-Z0-9_]{1,100})['"]"""),
)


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


def _classify_infra_file(name: str, rel: str) -> str | None:
    if _is_forbidden_env_path(rel):
        return None
    low = name.lower()
    if is_allowed_env_example(name):
        return "env_examples"
    if _DOCKERFILE_RE.match(name):
        return "dockerfiles"
    if _COMPOSE_RE.match(name):
        return "composes"
    if rel.startswith(".github/workflows/") and _YAML_EXT_RE.search(low):
        return "workflows"
    if rel == ".gitlab-ci.yml":
        return "gitlab_ci"
    if _YAML_EXT_RE.search(low):
        return "yaml_other"
    return None


def _discover_infra_candidates(root: Path) -> dict[str, list[str]]:
    buckets: dict[str, list[str]] = {
        "env_examples": [],
        "dockerfiles": [],
        "composes": [],
        "workflows": [],
        "gitlab_ci": [],
        "yaml_other": [],
    }
    if not root.is_dir():
        return buckets
    total_found = 0

    def walk(directory: Path, prefix: str, depth: int) -> None:
        nonlocal total_found
        if depth > _MAX_SCAN_DEPTH or total_found >= _MAX_INFRA_FILES:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            if total_found >= _MAX_INFRA_FILES:
                return
            try:
                if entry.is_symlink():
                    continue
                rel = f"{prefix}/{entry.name}" if prefix else entry.name
                if entry.is_file(follow_symlinks=False):
                    bucket = _classify_infra_file(entry.name, rel)
                    if bucket is not None:
                        buckets[bucket].append(rel)
                        total_found += 1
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


def _join_dockerfile_lines(text: str) -> list[str]:
    joined: list[str] = []
    buf = ""
    for raw in text.splitlines():
        stripped = raw.rstrip()
        if stripped.endswith("\\") and not stripped.lstrip().startswith("#"):
            buf += stripped[:-1] + " "
        else:
            buf += stripped
            joined.append(buf)
            buf = ""
    if buf:
        joined.append(buf)
    return joined


def _extract_dockerfile_env_keys(rest: str, directive: str) -> list[str]:
    keys: list[str] = []
    if directive == "ARG":
        key = rest.split("=", 1)[0].strip().split()[0] if rest.strip() else ""
        if key:
            keys.append(key)
        return keys
    if "=" in rest:
        for tok in re.findall(r"([A-Za-z_][A-Za-z0-9_]*)\s*=", rest):
            if tok not in keys:
                keys.append(tok)
    else:
        parts = rest.strip().split()
        if parts and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", parts[0]):
            keys.append(parts[0])
    return keys


def _parse_dockerfile(rel: str, text: str) -> dict[str, Any]:
    images: list[str] = []
    ports: list[str] = []
    env_keys: list[str] = []
    stages: list[str] = []

    for line in _join_dockerfile_lines(text):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split(None, 1)
        if len(parts) < 2:
            continue
        instr, rest = parts[0].upper(), parts[1].strip()
        if instr == "FROM":
            tokens = rest.split()
            if tokens:
                img = tokens[0]
                if img not in images:
                    images.append(img)
                if len(tokens) >= 3 and tokens[1].upper() == "AS" and tokens[2] not in stages:
                    stages.append(tokens[2])
        elif instr == "EXPOSE":
            for tok in rest.split():
                clean_port = tok.split("/", 1)[0].strip()
                if clean_port and clean_port not in ports:
                    ports.append(clean_port)
        elif instr in ("ENV", "ARG"):
            for k in _extract_dockerfile_env_keys(rest, instr):
                if k not in env_keys:
                    env_keys.append(k)

    return {
        "kind": "dockerfile",
        "name": posixpath.basename(rel),
        "file": rel,
        "images": images,
        "ports": ports,
        "depends_on": stages,
        "env_keys": env_keys,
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
    out: list[dict[str, Any]] = []
    for svc_name, cfg in services.items():
        if not isinstance(cfg, dict):
            continue
        raw_img = cfg.get("image")
        images = [str(raw_img).strip()] if isinstance(raw_img, str) and raw_img.strip() else []
        raw_ports = cfg.get("ports")
        ports = [str(p).strip() for p in raw_ports] if isinstance(raw_ports, list) else []
        raw_deps = cfg.get("depends_on")
        if isinstance(raw_deps, (list, dict)):
            depends = [str(d).strip() for d in raw_deps if str(d).strip()]
        else:
            depends = []
        env_keys = _extract_env_keys_from_block(cfg.get("environment"))
        out.append({
            "kind": "compose_service",
            "name": str(svc_name),
            "file": rel,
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
            "kind": "k8s_resource",
            "resource_kind": kind,
            "name": res_name,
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


def _parse_github_workflow(rel: str, text: str) -> dict[str, Any] | None:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(data, dict):
        return None
    raw_on = data["on"] if "on" in data else data.get(True)
    triggers = _normalize_triggers(raw_on)
    top_env = _extract_env_keys_from_block(data.get("env"))
    jobs_out: list[dict[str, Any]] = []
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
                    steps_out.append({
                        "name": str(step.get("name") or step.get("uses") or f"step-{idx + 1}"),
                        "uses": str(step["uses"]) if isinstance(step.get("uses"), str) else None,
                        "has_run": bool(step.get("run")),
                    })
            jobs_out.append({
                "id": str(job_id),
                "name": str(job_cfg.get("name") or job_id),
                "runs_on": str(job_cfg.get("runs-on") or ""),
                "needs": needs,
                "env_keys": job_env,
                "steps": steps_out,
            })

    all_env = list(top_env)
    for j in jobs_out:
        for k in j["env_keys"]:
            if k not in all_env:
                all_env.append(k)

    return {
        "provider": "github_actions",
        "name": str(data.get("name") or posixpath.basename(rel)),
        "file": rel,
        "triggers": triggers,
        "stages": [j["id"] for j in jobs_out],
        "jobs": jobs_out,
        "env_keys": all_env,
    }


def _parse_gitlab_ci(rel: str, text: str) -> dict[str, Any] | None:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(data, dict):
        return None
    stages = [str(s) for s in data.get("stages", [])] if isinstance(data.get("stages"), list) else []
    top_env = _extract_env_keys_from_block(data.get("variables"))
    jobs_out: list[dict[str, Any]] = []
    for key, val in data.items():
        if str(key) in _GITLAB_RESERVED_TOP_KEYS or str(key).startswith("."):
            continue
        if not isinstance(val, dict):
            continue
        job_env = _extract_env_keys_from_block(val.get("variables"))
        raw_needs = val.get("needs")
        needs = [str(n) for n in raw_needs] if isinstance(raw_needs, list) else []
        script_val = val.get("script")
        steps_count = len(script_val) if isinstance(script_val, list) else (1 if script_val else 0)
        jobs_out.append({
            "id": str(key),
            "name": str(key),
            "stage": str(val.get("stage") or "test"),
            "image": str(val["image"]) if isinstance(val.get("image"), str) else "",
            "needs": needs,
            "env_keys": job_env,
            "steps": [{"name": f"script-{i + 1}", "uses": None, "has_run": True} for i in range(steps_count)],
        })

    all_env = list(top_env)
    for j in jobs_out:
        for k in j["env_keys"]:
            if k not in all_env:
                all_env.append(k)

    return {
        "provider": "gitlab_ci",
        "name": "GitLab CI",
        "file": rel,
        "triggers": [],
        "stages": stages or list(dict.fromkeys(j["stage"] for j in jobs_out)),
        "jobs": jobs_out,
        "env_keys": all_env,
    }


def _collect_env_usages_from_graph(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, set[tuple[str, int]]]:
    usages: dict[str, set[tuple[str, int]]] = defaultdict(set)
    conn = store.conn

    # 1. Nút CONFIG_KEY + cạnh REFERENCES trong đồ thị
    rows = conn.execute(
        "SELECT nk.ten_day_du AS key_name, ts.duong_dan_tuong_doi AS src_file, c.dong_bang_chung AS line"
        " FROM nut nk"
        " JOIN canh c ON c.ma_nut_dich = nk.ma_nut"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE nk.loai_nut = ? AND c.loai_canh = 'REFERENCES'",
        (NodeKind.CONFIG_KEY.value,),
    ).fetchall()
    for r in rows:
        src_file = str(r["src_file"])
        if src_file == EXTERNAL_FILE or _is_forbidden_env_path(src_file):
            continue
        if keep_file is not None and not keep_file(src_file):
            continue
        key = str(r["key_name"]).strip()
        if _ENV_KEY_NAME_RE.fullmatch(key):
            usages[key].add((src_file, int(r["line"] or 1)))

    # 2. Quét mã nguồn đã lập chỉ mục trong `tep` (bắt cả khoá thiếu trong .env.example)
    tep_rows = conn.execute(
        "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for r in tep_rows:
        rel = str(r["duong_dan_tuong_doi"])
        lang = str(r["ngon_ngu"]).lower()
        if rel == EXTERNAL_FILE or "://" in rel or _is_forbidden_env_path(rel):
            continue
        if lang in _DOC_OR_ASSET_LANGS or posixpath.splitext(rel)[1].lower() in _DOC_OR_ASSET_EXTS:
            continue
        text = _safe_read_text(root, rel, max_bytes=MAX_CODE_SCAN_BYTES, keep_file=keep_file)
        if not text:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            for pat in _ENV_USAGE_PATTERNS:
                for m in pat.finditer(line):
                    usages[m.group(1)].add((rel, lineno))

    return usages


def _scan_infra_artifacts(
    root_path: Path,
    buckets: dict[str, list[str]],
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, set[str]], dict[str, set[str]]]:
    containers: list[dict[str, Any]] = []
    pipelines: list[dict[str, Any]] = []
    example_files_by_key: dict[str, set[str]] = defaultdict(set)
    infra_files_by_key: dict[str, set[str]] = defaultdict(set)

    def read_bucket(name: str) -> list[tuple[str, str]]:
        out: list[tuple[str, str]] = []
        for rel in sorted(buckets[name]):
            txt = _safe_read_text(root_path, rel, max_bytes=MAX_INFRA_FILE_BYTES, keep_file=keep_file)
            if txt is not None:
                out.append((rel, txt))
        return out

    def record_item(target_list: list[dict[str, Any]], rel: str, item: dict[str, Any]) -> None:
        target_list.append(item)
        for k in item["env_keys"]:
            infra_files_by_key[k].add(rel)

    for rel, text in read_bucket("env_examples"):
        for line in text.splitlines():
            m = _ENV_KEY_LINE_RE.match(line)
            if m:
                example_files_by_key[m.group(1)].add(rel)

    for rel, text in read_bucket("dockerfiles"):
        record_item(containers, rel, _parse_dockerfile(rel, text))
    for rel, text in read_bucket("composes"):
        for item in _parse_compose(rel, text):
            record_item(containers, rel, item)
    for rel, text in read_bucket("yaml_other"):
        for item in _parse_k8s_yaml(rel, text):
            record_item(containers, rel, item)
    for rel, text in read_bucket("workflows"):
        wf = _parse_github_workflow(rel, text)
        if wf is not None:
            record_item(pipelines, rel, wf)
    for rel, text in read_bucket("gitlab_ci"):
        gl = _parse_gitlab_ci(rel, text)
        if gl is not None:
            record_item(pipelines, rel, gl)

    return containers, pipelines, example_files_by_key, infra_files_by_key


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
    containers, pipelines, example_files_by_key, infra_files_by_key = _scan_infra_artifacts(
        root_path, buckets, keep_file
    )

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

    return {
        "containers": containers,
        "pipelines": pipelines,
        "env_vars": env_vars,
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
