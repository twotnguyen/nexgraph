"""Bộ quét manifest & lockfile dùng chung tầng `indexing/sources` (100% offline, an toàn trong `root`).

Đặt tại tầng `indexing` để cả `analysis/arch` và `analysis/stack` dùng chung theo một chiều,
không tạo vòng phụ thuộc giữa các package con của `analysis/`.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import tomllib
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import yaml

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes

MAX_MANIFEST_BYTES = 256 * 1024
MAX_LOCKFILE_BYTES = 8 * 1024 * 1024
_MAX_SCAN_DEPTH = 6
_MAX_MANIFEST_FILES = 256
_MAX_LOCKFILES = 64

_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", ".venv", "venv", "node_modules", "dist", "build",
    "out", "target", "__pycache__", ".dart_tool", ".mypy_cache", ".pytest_cache",
    "pods", ".gradle", "vendor", "vendored", "third_party",
    "test", "tests", "__tests__", "fixtures", "__fixtures__", "snapshots",
    "__snapshots__", "eval", "evals", "conformance", "__mocks__",
})

_MANIFEST_FILENAMES = frozenset({
    "package.json",
    "pnpm-workspace.yaml",
    "pyproject.toml",
    "pubspec.yaml",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "build.sbt",
    "module.bazel",
    "go.mod",
    "composer.json",
    "gemfile",
    "cargo.toml",
    "package.swift",
})

_LOCKFILE_FILENAMES = frozenset({
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "uv.lock",
    "poetry.lock",
    "cargo.lock",
    "go.sum",
    "composer.lock",
    "gemfile.lock",
    "pubspec.lock",
})

_ECOSYSTEM_LOCKFILES: dict[str, tuple[str, ...]] = {
    "npm": ("package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"),
    "pypi": ("uv.lock", "poetry.lock"),
    "cargo": ("Cargo.lock",),
    "go": ("go.sum",),
    "composer": ("composer.lock",),
    "rubygems": ("Gemfile.lock",),
    "pub": ("pubspec.lock",),
}

_PEP508_NAME_RE = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(.*)$")
_REQ_FILE_RE = re.compile(r"^requirements(?:[-_.][A-Za-z0-9_-]+)?\.txt$", re.IGNORECASE)
_GRADLE_STR_DEP_RE = re.compile(
    r"""(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*|\s+)['"]([^:'"\s]+):([^:'"\s]+)(?::([^'"\s)]*))?['"]"""
)
_GRADLE_MAP_DEP_RE = re.compile(
    r"""(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(?[^)\n]*\bgroup\s*[:=]\s*['"]([^'"]+)['"][^)\n]*\bname\s*[:=]\s*['"]([^'"]+)['"](?:[^)\n]*\bversion\s*[:=]\s*['"]([^'"]+)['"])?"""
)
_GEM_LINE_RE = re.compile(
    r"""^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?(.*)$"""
)
_SWIFT_PKG_BLOCK_RE = re.compile(r"\.package\s*\(([^()]+(?:\([^()]*\)[^()]*)*)\)", re.DOTALL)
_SWIFT_URL_RE = re.compile(r"""url\s*:\s*['"]([^'"]+)['"]""")
_SWIFT_NAME_RE = re.compile(r"""name\s*:\s*['"]([^'"]+)['"]""")
_SWIFT_VER_RE = re.compile(r"""(?:from|exact|branch|revision)\s*:\s*['"]([^'"]+)['"]""")
_XML_BOMB_RE = re.compile(r"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_GO_INDIRECT_RE = re.compile(r"//\s*indirect\b")
_GO_REQUIRE_LINE_RE = re.compile(r"""^\s*([^\s/]+(?:/[^\s]+)*)\s+(v[^\s]+)(?:\s+//\s*indirect)?\s*$""")


@dataclass(frozen=True)
class ManifestDependency:
    name: str
    version: str
    resolved_version: str | None
    license: str | None
    ecosystem: str
    manifest_file: str
    is_dev: bool

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ManifestInfo:
    path: str
    kind: str
    ecosystem: str
    name: str | None = None
    version: str | None = None
    license: str | None = None
    is_monorepo: bool = False
    has_cli: bool = False
    lockfile: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ManifestScanResult:
    manifests: tuple[ManifestInfo, ...]
    dependencies: tuple[ManifestDependency, ...]
    ecosystems: tuple[str, ...]
    lockfiles: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "manifests": [m.to_dict() for m in self.manifests],
            "dependencies": [d.to_dict() for d in self.dependencies],
            "ecosystems": list(self.ecosystems),
            "lockfiles": list(self.lockfiles),
        }


@dataclass(frozen=True)
class _LockEntry:
    version: str | None = None
    license: str | None = None


def safe_read_repo_text(
    root: Path,
    rel_path: str,
    *,
    max_bytes: int = MAX_MANIFEST_BYTES,
    keep_file: Callable[[str], bool] | None = None,
) -> str | None:
    """Đọc tệp văn bản UTF-8 an toàn trong `root`, chặn symlink, path traversal, NUL và quá cỡ."""
    clean = rel_path.replace("\\", "/").strip("/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        return None
    if keep_file is not None and not keep_file(clean):
        return None
    try:
        _, raw = read_contained_bytes(Path(root), clean, max_bytes=max_bytes)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError, ValueError):
        return None
    if b"\x00" in raw:
        return None
    text = raw.decode("utf-8", errors="replace")
    return text[1:] if text.startswith("\ufeff") else text


def _is_manifest_filename(name: str) -> bool:
    low = name.lower()
    return low in _MANIFEST_FILENAMES or low.endswith(".csproj") or bool(_REQ_FILE_RE.match(name))


def _is_lockfile_filename(name: str) -> bool:
    return name.lower() in _LOCKFILE_FILENAMES


def _collect_candidates(root: Path) -> tuple[list[str], list[str]]:
    manifests: list[str] = []
    lockfiles: list[str] = []
    root_path = Path(root)
    if not root_path.is_dir():
        return manifests, lockfiles

    def walk_dir(directory: Path, prefix: str, depth: int) -> None:
        if depth > _MAX_SCAN_DEPTH or (
            len(manifests) >= _MAX_MANIFEST_FILES and len(lockfiles) >= _MAX_LOCKFILES
        ):
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        subdirs: list[tuple[Path, str]] = []
        for entry in entries:
            try:
                is_junc = getattr(entry, "is_junction", None)
                if entry.is_symlink() or (callable(is_junc) and is_junc()):
                    continue
                rel = f"{prefix}/{entry.name}" if prefix else entry.name
                if entry.is_file(follow_symlinks=False):
                    if _is_manifest_filename(entry.name) and len(manifests) < _MAX_MANIFEST_FILES:
                        manifests.append(rel)
                    elif _is_lockfile_filename(entry.name) and len(lockfiles) < _MAX_LOCKFILES:
                        lockfiles.append(rel)
                elif (
                    entry.is_dir(follow_symlinks=False)
                    and entry.name.lower() not in _SKIP_DIRS
                    and not entry.name.startswith(".")
                ):
                    subdirs.append((Path(entry.path), rel))
            except OSError:
                continue
        if depth < _MAX_SCAN_DEPTH:
            for sub_path, sub_rel in subdirs:
                walk_dir(sub_path, sub_rel, depth + 1)

    walk_dir(root_path, "", 0)
    return manifests, lockfiles


def _norm_pkg_key(ecosystem: str, name: str) -> str:
    low = name.strip().lower()
    if ecosystem == "pypi":
        return re.sub(r"[-_.]+", "-", low)
    return low


def _detect_license_from_file(root: Path, manifest_rel: str, rel_lic_file: str,
                              keep_file: Callable[[str], bool] | None = None) -> str:
    base_dir = posixpath.dirname(manifest_rel)
    joined = posixpath.normpath(posixpath.join(base_dir, rel_lic_file)) if base_dir else posixpath.normpath(rel_lic_file)
    text = safe_read_repo_text(root, joined, max_bytes=32 * 1024, keep_file=keep_file)
    if text:
        head = text[:2048]
        for marker, spdx in (
            ("Apache License", "Apache-2.0"),
            ("MIT License", "MIT"),
            ("BSD 3-Clause", "BSD-3-Clause"),
            ("BSD 2-Clause", "BSD-2-Clause"),
            ("Mozilla Public License", "MPL-2.0"),
            ("ISC License", "ISC"),
            ("GNU GENERAL PUBLIC LICENSE", "GPL"),
            ("GNU AFFERO GENERAL PUBLIC LICENSE", "AGPL"),
            ("GNU LESSER GENERAL PUBLIC LICENSE", "LGPL"),
        ):
            if marker.lower() in head.lower():
                return spdx
    return f"file:{rel_lic_file.strip()}"


def _extract_license_text(value: Any, *, root: Path | None = None, manifest_rel: str = "",
                          keep_file: Callable[[str], bool] | None = None) -> str | None:
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned or None
    if isinstance(value, dict):
        for key in ("type", "text", "name"):
            if isinstance(value.get(key), str) and value[key].strip():
                return value[key].strip()
        if isinstance(value.get("file"), str) and value["file"].strip():
            lic_file = value["file"].strip()
            if root is not None:
                return _detect_license_from_file(root, manifest_rel, lic_file, keep_file=keep_file)
            return f"file:{lic_file}"
    if isinstance(value, list):
        parts = [str(item).strip() for item in value if isinstance(item, str) and item.strip()]
        return ", ".join(parts) if parts else None
    return None


def _parse_pep508(raw: str) -> tuple[str, str] | None:
    no_marker = raw.split(";", 1)[0].strip()
    if not no_marker or no_marker.startswith("#"):
        return None
    if " @ " in no_marker:
        name_part, url_part = no_marker.split(" @ ", 1)
        m = _PEP508_NAME_RE.match(name_part)
        if not m:
            return None
        return m.group(1), url_part.strip()
    m = _PEP508_NAME_RE.match(no_marker)
    if not m:
        return None
    return m.group(1), m.group(2).strip()


def _parse_package_json(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    try:
        data = json.loads(text)
    except ValueError:
        return None, []
    if not isinstance(data, dict):
        return None, []
    info = ManifestInfo(
        path=rel,
        kind="package.json",
        ecosystem="npm",
        name=data.get("name") if isinstance(data.get("name"), str) else None,
        version=data.get("version") if isinstance(data.get("version"), str) else None,
        license=_extract_license_text(data.get("license") or data.get("licenses")),
        is_monorepo="workspaces" in data,
        has_cli=bool(data.get("bin")),
    )
    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()
    for section_name, is_dev in (
        ("dependencies", False),
        ("peerDependencies", False),
        ("optionalDependencies", False),
        ("devDependencies", True),
    ):
        section = data.get(section_name)
        if not isinstance(section, dict):
            continue
        for pkg_name, pkg_ver in section.items():
            name_str = str(pkg_name).strip()
            if not name_str or (name_str, is_dev) in seen:
                continue
            seen.add((name_str, is_dev))
            deps.append(
                ManifestDependency(
                    name=name_str,
                    version=str(pkg_ver).strip() if pkg_ver is not None else "",
                    resolved_version=None,
                    license=None,
                    ecosystem="npm",
                    manifest_file=rel,
                    is_dev=is_dev,
                )
            )
    return info, deps


def _poetry_dep_version(spec: Any) -> str:
    if isinstance(spec, str):
        return spec.strip()
    if isinstance(spec, dict):
        ver = spec.get("version")
        return str(ver).strip() if ver is not None else ""
    return ""


def _collect_poetry_deps(
    poetry: dict[str, Any],
    rel: str,
    seen: set[tuple[str, bool]],
) -> list[ManifestDependency]:
    deps: list[ManifestDependency] = []

    def add_dict(table: Any, *, is_dev: bool) -> None:
        if not isinstance(table, dict):
            return
        for pkg_name, spec in table.items():
            name_str = str(pkg_name)
            if name_str.lower() == "python":
                continue
            key = (name_str.lower(), is_dev)
            if key not in seen:
                seen.add(key)
                deps.append(ManifestDependency(name_str, _poetry_dep_version(spec), None, None, "pypi", rel, is_dev))

    add_dict(poetry.get("dependencies"), is_dev=False)
    add_dict(poetry.get("dev-dependencies"), is_dev=True)
    poetry_groups = poetry.get("group")
    if isinstance(poetry_groups, dict):
        for gname, gdata in poetry_groups.items():
            if isinstance(gdata, dict):
                is_dev = str(gname).lower() in {"dev", "test", "tests", "lint", "docs"}
                add_dict(gdata.get("dependencies"), is_dev=is_dev)
    return deps


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _parse_pyproject(
    text: str,
    rel: str,
    *,
    root: Path | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None, []
    if not isinstance(data, dict):
        return None, []
    project = _as_dict(data.get("project"))
    tool = _as_dict(data.get("tool"))
    poetry = _as_dict(tool.get("poetry"))
    uv_cfg = _as_dict(tool.get("uv"))

    name = project.get("name") or poetry.get("name")
    version = project.get("version") or poetry.get("version")
    lic = _extract_license_text(
        project.get("license") or poetry.get("license"),
        root=root,
        manifest_rel=rel,
        keep_file=keep_file,
    )
    has_cli = bool(project.get("scripts") or project.get("gui-scripts") or poetry.get("scripts"))
    is_monorepo = isinstance(uv_cfg.get("workspace"), dict)

    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()

    def add_pep_list(items: Any, *, is_dev: bool) -> None:
        if not isinstance(items, list):
            return
        for raw in items:
            if not isinstance(raw, str):
                continue
            parsed = _parse_pep508(raw)
            if not parsed:
                continue
            pkg_name, spec = parsed
            key = (pkg_name.lower(), is_dev)
            if key not in seen:
                seen.add(key)
                deps.append(ManifestDependency(pkg_name, spec, None, None, "pypi", rel, is_dev))

    add_pep_list(project.get("dependencies"), is_dev=False)
    opt_deps = project.get("optional-dependencies")
    if isinstance(opt_deps, dict):
        for group_name, items in opt_deps.items():
            is_dev = str(group_name).lower() in {"dev", "test", "tests", "lint", "typing", "docs", "ci"}
            add_pep_list(items, is_dev=is_dev)

    dep_groups = data.get("dependency-groups")
    if isinstance(dep_groups, dict):
        for items in dep_groups.values():
            add_pep_list(items, is_dev=True)

    deps.extend(_collect_poetry_deps(poetry, rel, seen))

    info = ManifestInfo(
        path=rel,
        kind="pyproject.toml",
        ecosystem="pypi",
        name=str(name) if isinstance(name, str) else None,
        version=str(version) if isinstance(version, str) else None,
        license=lic,
        is_monorepo=is_monorepo,
        has_cli=has_cli,
    )
    return info, deps


def _parse_requirements(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    low_name = posixpath.basename(rel).lower()
    is_dev = any(tok in low_name for tok in ("dev", "test", "lint", "doc"))
    deps: list[ManifestDependency] = []
    seen: set[str] = set()
    for raw_line in text.splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line or line.startswith("-"):
            continue
        parsed = _parse_pep508(line)
        if not parsed:
            continue
        pkg_name, spec = parsed
        key = pkg_name.lower()
        if key in seen:
            continue
        seen.add(key)
        deps.append(ManifestDependency(pkg_name, spec, None, None, "pypi", rel, is_dev))
    return ManifestInfo(path=rel, kind="requirements.txt", ecosystem="pypi"), deps


def _parse_pubspec(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None, []
    if not isinstance(data, dict):
        return None, []
    deps: list[ManifestDependency] = []
    for section_name, is_dev in (("dependencies", False), ("dev_dependencies", True)):
        section = data.get(section_name)
        if not isinstance(section, dict):
            continue
        for pkg_name, spec in section.items():
            name_str = str(pkg_name).strip()
            if not name_str:
                continue
            if isinstance(spec, dict) and "sdk" in spec:
                ver_str = f"sdk:{spec['sdk']}"
            elif isinstance(spec, dict):
                ver_str = str(spec.get("version") or spec.get("git") or spec.get("path") or "").strip()
            elif spec is None:
                ver_str = ""
            else:
                ver_str = str(spec).strip()
            deps.append(ManifestDependency(name_str, ver_str, None, None, "pub", rel, is_dev))
    info = ManifestInfo(
        path=rel,
        kind="pubspec.yaml",
        ecosystem="pub",
        name=str(data["name"]) if isinstance(data.get("name"), str) else None,
        version=str(data["version"]) if isinstance(data.get("version"), str) else None,
    )
    return info, deps


def _safe_xml_root(text: str) -> ET.Element | None:
    if _XML_BOMB_RE.search(text):
        return None
    try:
        return ET.fromstring(text)
    except ET.ParseError:
        return None


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _parse_csproj(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    root = _safe_xml_root(text)
    if root is None:
        return None, []
    name = posixpath.basename(rel).rsplit(".", 1)[0]
    version: str | None = None
    lic: str | None = None
    has_cli = False
    deps: list[ManifestDependency] = []

    for elem in root.iter():
        tag = _local_tag(elem.tag)
        if tag == "Version" and elem.text and version is None:
            version = elem.text.strip()
        elif tag in ("PackageLicenseExpression", "License") and elem.text and lic is None:
            lic = elem.text.strip()
        elif tag == "OutputType" and elem.text and elem.text.strip().lower() in ("exe", "winexe"):
            has_cli = True
        elif tag == "PackageReference":
            pkg = (elem.attrib.get("Include") or elem.attrib.get("Update") or "").strip()
            if not pkg:
                continue
            ver = (elem.attrib.get("Version") or "").strip()
            priv = (elem.attrib.get("PrivateAssets") or "").strip().lower()
            for child in elem:
                ctag = _local_tag(child.tag)
                if ctag == "Version" and not ver and child.text:
                    ver = child.text.strip()
                elif ctag == "PrivateAssets" and not priv and child.text:
                    priv = child.text.strip().lower()
            is_dev = priv == "all" or pkg.lower() in {
                "microsoft.net.test.sdk", "xunit", "xunit.runner.visualstudio", "nunit",
                "nunit3testadapter", "mstest.testframework", "mstest.testadapter", "coverlet.collector",
            }
            deps.append(ManifestDependency(pkg, ver, None, None, "nuget", rel, is_dev))

    info = ManifestInfo(
        path=rel,
        kind="csproj",
        ecosystem="nuget",
        name=name,
        version=version,
        license=lic,
        has_cli=has_cli,
    )
    return info, deps


def _xml_child_text(elem: ET.Element, child_name: str) -> str | None:
    for child in elem:
        if _local_tag(child.tag) == child_name and child.text:
            return child.text.strip()
    return None


def _resolve_maven_prop(value: str, props: dict[str, str]) -> str:
    if value.startswith("${") and value.endswith("}"):
        key = value[2:-1].strip()
        return props.get(key, value)
    return value


def _parse_pom_xml(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    root = _safe_xml_root(text)
    if root is None:
        return None, []
    props: dict[str, str] = {}
    group_id = _xml_child_text(root, "groupId")
    artifact_id = _xml_child_text(root, "artifactId")
    version = _xml_child_text(root, "version")
    lic: str | None = None
    is_monorepo = False
    deps: list[ManifestDependency] = []

    for child in root:
        ctag = _local_tag(child.tag)
        if ctag == "properties":
            for p in child:
                if p.text:
                    props[_local_tag(p.tag)] = p.text.strip()
        elif ctag == "modules" and len(list(child)) > 0:
            is_monorepo = True
        elif ctag == "licenses":
            for lic_el in child:
                if _local_tag(lic_el.tag) == "license":
                    lic = _xml_child_text(lic_el, "name") or lic
        elif ctag == "dependencies":
            for dep in child:
                if _local_tag(dep.tag) != "dependency":
                    continue
                gid = _xml_child_text(dep, "groupId") or ""
                aid = _xml_child_text(dep, "artifactId") or ""
                if not aid:
                    continue
                full_name = f"{gid}:{aid}" if gid else aid
                raw_ver = _xml_child_text(dep, "version") or ""
                resolved = _resolve_maven_prop(raw_ver, props) if raw_ver else ""
                scope = (_xml_child_text(dep, "scope") or "").lower()
                is_dev = scope in {"test"}
                deps.append(ManifestDependency(full_name, resolved, None, None, "maven", rel, is_dev))

    proj_name = f"{group_id}:{artifact_id}" if (group_id and artifact_id) else artifact_id
    info = ManifestInfo(
        path=rel,
        kind="pom.xml",
        ecosystem="maven",
        name=proj_name,
        version=version,
        license=lic,
        is_monorepo=is_monorepo,
    )
    return info, deps


def _parse_gradle(text: str, rel: str, kind: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()
    dev_configs = {"testimplementation", "testruntimeonly", "testcompileonly", "androidtestimplementation"}

    for m in _GRADLE_STR_DEP_RE.finditer(text):
        cfg, gid, aid, ver = m.group(1).lower(), m.group(2), m.group(3), (m.group(4) or "").strip()
        is_dev = cfg in dev_configs
        name = f"{gid}:{aid}"
        if (name, is_dev) not in seen:
            seen.add((name, is_dev))
            deps.append(ManifestDependency(name, ver, None, None, "gradle", rel, is_dev))

    for m in _GRADLE_MAP_DEP_RE.finditer(text):
        cfg, gid, aid, ver = m.group(1).lower(), m.group(2), m.group(3), (m.group(4) or "").strip()
        is_dev = cfg in dev_configs
        name = f"{gid}:{aid}"
        if (name, is_dev) not in seen:
            seen.add((name, is_dev))
            deps.append(ManifestDependency(name, ver, None, None, "gradle", rel, is_dev))

    return ManifestInfo(path=rel, kind=kind, ecosystem="gradle"), deps


def _parse_go_mod(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    module_name: str | None = None
    go_ver: str | None = None
    deps: list[ManifestDependency] = []
    in_require = False
    seen: set[str] = set()

    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        if line.startswith("module "):
            module_name = line[7:].strip()
            continue
        if line.startswith("go "):
            go_ver = line[3:].strip()
            continue
        if line.startswith("require ("):
            in_require = True
            continue
        if in_require:
            if line == ")":
                in_require = False
                continue
            m = _GO_REQUIRE_LINE_RE.match(line)
            if m and _GO_INDIRECT_RE.search(line):
                continue  # dep bắc cầu (`// indirect`), không phải thư viện dự án khai báo trực tiếp
            if m and m.group(1) not in seen:
                seen.add(m.group(1))
                deps.append(ManifestDependency(m.group(1), m.group(2), None, None, "go", rel, False))
        elif line.startswith("require "):
            m = _GO_REQUIRE_LINE_RE.match(line[8:])
            if m and _GO_INDIRECT_RE.search(line):
                continue
            if m and m.group(1) not in seen:
                seen.add(m.group(1))
                deps.append(ManifestDependency(m.group(1), m.group(2), None, None, "go", rel, False))

    return ManifestInfo(path=rel, kind="go.mod", ecosystem="go", name=module_name, version=go_ver), deps


def _parse_composer_json(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    try:
        data = json.loads(text)
    except ValueError:
        return None, []
    if not isinstance(data, dict):
        return None, []
    deps: list[ManifestDependency] = []
    for section_name, is_dev in (("require", False), ("require-dev", True)):
        section = data.get(section_name)
        if not isinstance(section, dict):
            continue
        for pkg_name, ver in section.items():
            name_str = str(pkg_name).strip()
            if not name_str or name_str.lower() == "php" or name_str.lower().startswith("ext-"):
                continue
            deps.append(ManifestDependency(name_str, str(ver).strip(), None, None, "composer", rel, is_dev))
    info = ManifestInfo(
        path=rel,
        kind="composer.json",
        ecosystem="composer",
        name=data.get("name") if isinstance(data.get("name"), str) else None,
        version=data.get("version") if isinstance(data.get("version"), str) else None,
        license=_extract_license_text(data.get("license")),
        has_cli=bool(data.get("bin")),
    )
    return info, deps


def _parse_gemfile(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()
    group_stack: list[bool] = []
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("group ") and line.endswith(" do"):
            is_dev_group = ":development" in line or ":test" in line
            group_stack.append(is_dev_group)
            continue
        if line == "end" and group_stack:
            group_stack.pop()
            continue
        m = _GEM_LINE_RE.match(line)
        if not m:
            continue
        name = m.group(1)
        ver = (m.group(2) or "").strip()
        tail = m.group(3) or ""
        is_dev = any(group_stack) or ":development" in tail or ":test" in tail
        if (name, is_dev) not in seen:
            seen.add((name, is_dev))
            deps.append(ManifestDependency(name, ver, None, None, "rubygems", rel, is_dev))
    return ManifestInfo(path=rel, kind="Gemfile", ecosystem="rubygems"), deps


def _cargo_dep_version(spec: Any) -> str:
    if isinstance(spec, str):
        return spec.strip()
    if isinstance(spec, dict):
        if spec.get("workspace") is True:
            return "workspace"
        ver = spec.get("version")
        return str(ver).strip() if ver is not None else ""
    return ""


def _parse_cargo_toml(text: str, rel: str) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None, []
    if not isinstance(data, dict):
        return None, []
    pkg = _as_dict(data.get("package"))
    ws = _as_dict(data.get("workspace"))

    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()

    def add_table(table: Any, *, is_dev: bool) -> None:
        if not isinstance(table, dict):
            return
        for dep_key, spec in table.items():
            pkg_name = str(spec.get("package") if isinstance(spec, dict) and spec.get("package") else dep_key)
            if (pkg_name, is_dev) not in seen:
                seen.add((pkg_name, is_dev))
                deps.append(ManifestDependency(pkg_name, _cargo_dep_version(spec), None, None, "cargo", rel, is_dev))

    add_table(data.get("dependencies"), is_dev=False)
    add_table(ws.get("dependencies"), is_dev=False)
    add_table(data.get("dev-dependencies"), is_dev=True)
    add_table(data.get("build-dependencies"), is_dev=True)

    target_tbl = data.get("target")
    if isinstance(target_tbl, dict):
        for cfg in target_tbl.values():
            if isinstance(cfg, dict):
                add_table(cfg.get("dependencies"), is_dev=False)
                add_table(cfg.get("dev-dependencies"), is_dev=True)

    info = ManifestInfo(
        path=rel,
        kind="Cargo.toml",
        ecosystem="cargo",
        name=pkg.get("name") if isinstance(pkg.get("name"), str) else None,
        version=pkg.get("version") if isinstance(pkg.get("version"), str) else None,
        license=_extract_license_text(pkg.get("license")),
        is_monorepo="workspace" in data,
        has_cli=bool(data.get("bin")),
    )
    return info, deps


def _parse_package_swift(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    deps: list[ManifestDependency] = []
    seen: set[str] = set()
    name_m = re.search(r"""Package\s*\(\s*name\s*:\s*['"]([^'"]+)['"]""", text)
    for m in _SWIFT_PKG_BLOCK_RE.finditer(text):
        body = m.group(1)
        url_m = _SWIFT_URL_RE.search(body)
        explicit_m = _SWIFT_NAME_RE.search(body)
        ver_m = _SWIFT_VER_RE.search(body)
        pkg_name: str | None = explicit_m.group(1) if explicit_m else None
        if not pkg_name and url_m:
            tail = url_m.group(1).rstrip("/").rsplit("/", 1)[-1]
            pkg_name = tail.removesuffix(".git")
        if not pkg_name or pkg_name in seen:
            continue
        seen.add(pkg_name)
        deps.append(ManifestDependency(pkg_name, ver_m.group(1) if ver_m else "", None, None, "swift", rel, False))
    return ManifestInfo(path=rel, kind="Package.swift", ecosystem="swift", name=name_m.group(1) if name_m else None), deps


def _parse_pnpm_workspace(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        data = {}
    is_mono = isinstance(data, dict) and bool(data.get("packages"))
    return ManifestInfo(path=rel, kind="pnpm-workspace.yaml", ecosystem="npm", is_monorepo=is_mono), []


_SBT_NAME_RE = re.compile(r"""\bname\s*:=\s*["']([^"']+)["']""")
_SBT_VER_RE = re.compile(r"""\bversion\s*:=\s*["']([^"']+)["']""")
_SBT_DEP_RE = re.compile(r"""["']([^"'\s]+)["']\s*%%?\s*["']([^"'\s]+)["']\s*%\s*["']([^"'\s]+)["'](?:\s*%\s*([^\n,)]+))?""")
_BAZEL_MOD_RE = re.compile(r"""\bmodule\s*\(([^)]*)\)""", re.DOTALL)
_BAZEL_DEP_RE = re.compile(r"""\bbazel_dep\s*\(([^)]*)\)""", re.DOTALL)
_BAZEL_KV_RE = re.compile(r"""\b(name|version|dev_dependency)\s*=\s*(?:"([^"]*)"|'([^']*)'|(True|False))""")


def _parse_build_sbt(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    name_m = _SBT_NAME_RE.search(text)
    ver_m = _SBT_VER_RE.search(text)
    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()
    for m in _SBT_DEP_RE.finditer(text):
        org, art, ver, scope = m.group(1), m.group(2), m.group(3), (m.group(4) or "").lower()
        is_dev = "test" in scope
        pkg = f"{org}:{art}"
        if (pkg, is_dev) not in seen:
            seen.add((pkg, is_dev))
            deps.append(ManifestDependency(pkg, ver, None, None, "maven", rel, is_dev))
    return ManifestInfo(
        path=rel, kind="build.sbt", ecosystem="maven",
        name=name_m.group(1) if name_m else None,
        version=ver_m.group(1) if ver_m else None,
    ), deps


def _parse_module_bazel(text: str, rel: str) -> tuple[ManifestInfo, list[ManifestDependency]]:
    mod_name: str | None = None
    mod_ver: str | None = None
    mod_m = _BAZEL_MOD_RE.search(text)
    if mod_m:
        for kv in _BAZEL_KV_RE.finditer(mod_m.group(1)):
            k = kv.group(1)
            val = kv.group(2) if kv.group(2) is not None else kv.group(3)
            if k == "name" and val:
                mod_name = val
            elif k == "version" and val:
                mod_ver = val
    deps: list[ManifestDependency] = []
    seen: set[tuple[str, bool]] = set()
    for m in _BAZEL_DEP_RE.finditer(text):
        dname = dver = ""
        is_dev = False
        for kv in _BAZEL_KV_RE.finditer(m.group(1)):
            k = kv.group(1)
            val = kv.group(2) if kv.group(2) is not None else (kv.group(3) or kv.group(4) or "")
            if k == "name":
                dname = val
            elif k == "version":
                dver = val
            elif k == "dev_dependency":
                is_dev = val == "True"
        if dname and (dname, is_dev) not in seen:
            seen.add((dname, is_dev))
            deps.append(ManifestDependency(dname, dver, None, None, "bazel", rel, is_dev))
    return ManifestInfo(path=rel, kind="MODULE.bazel", ecosystem="bazel", name=mod_name, version=mod_ver), deps


def _ingest_catalog_section(catalogs: dict[tuple[str, str], str], container: object) -> None:
    if not isinstance(container, dict):
        return
    default_cat = container.get("catalog")
    if isinstance(default_cat, dict):
        for pkg, ver in default_cat.items():
            if isinstance(ver, str) and ver.strip():
                catalogs.setdefault(("", str(pkg).lower()), ver.strip())
    named_cats = container.get("catalogs")
    if isinstance(named_cats, dict):
        for cat_name, mapping in named_cats.items():
            if not isinstance(mapping, dict):
                continue
            for pkg, ver in mapping.items():
                if isinstance(ver, str) and ver.strip():
                    catalogs.setdefault((str(cat_name).strip(), str(pkg).lower()), ver.strip())


def _extract_catalog_entries(root: Path, manifest_paths: list[str], keep_file: Callable[[str], bool] | None) -> dict[tuple[str, str], str]:
    """Đọc `workspaces.catalog`/`workspaces.catalogs` (Bun/package.json) và `catalog`/`catalogs` (pnpm-workspace.yaml)."""
    catalogs: dict[tuple[str, str], str] = {}
    for rel in sorted(manifest_paths):
        low = posixpath.basename(rel).lower()
        if low not in ("package.json", "pnpm-workspace.yaml"):
            continue
        text = safe_read_repo_text(root, rel, max_bytes=MAX_MANIFEST_BYTES, keep_file=keep_file)
        if not text:
            continue
        if low == "package.json":
            try:
                data = json.loads(text)
            except ValueError:
                continue
            if isinstance(data, dict):
                _ingest_catalog_section(catalogs, data.get("workspaces"))
        else:
            try:
                data = yaml.safe_load(text)
            except yaml.YAMLError:
                continue
            _ingest_catalog_section(catalogs, data)
    return catalogs


# --- Lockfile Parsers (local-only, zero network) ---------------------------------------

def _parse_package_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = json.loads(text)
    except ValueError:
        return out
    if not isinstance(data, dict):
        return out
    packages = data.get("packages")
    if isinstance(packages, dict):
        for pkg_path, meta in packages.items():
            if not isinstance(meta, dict) or not pkg_path or "node_modules/" not in pkg_path:
                continue
            pkg_name = pkg_path.rsplit("node_modules/", 1)[-1]
            ver = str(meta.get("version") or "").strip() or None
            lic = _extract_license_text(meta.get("license"))
            out.setdefault(pkg_name.lower(), _LockEntry(ver, lic))
    deps = data.get("dependencies")
    if isinstance(deps, dict):
        for pkg_name, meta in deps.items():
            if isinstance(meta, dict):
                ver = str(meta.get("version") or "").strip() or None
                out.setdefault(str(pkg_name).lower(), _LockEntry(ver, None))
    return out


def _extract_pnpm_pkg_key(raw_key: str) -> tuple[str, str] | None:
    cleaned = raw_key.strip().strip("'\"")
    if cleaned.startswith("/"):
        cleaned = cleaned[1:]
    # Format examples: "@scope/pkg@1.2.3", "express@4.19.2", "express@4.19.2(peer)"
    cleaned = cleaned.split("(", 1)[0]
    if "@" not in cleaned:
        return None
    if cleaned.startswith("@"):
        idx = cleaned.find("@", 1)
        if idx <= 1:
            return None
        return cleaned[:idx].lower(), cleaned[idx + 1:]
    name, ver = cleaned.split("@", 1)
    return name.lower(), ver


def _parse_pnpm_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return out
    if not isinstance(data, dict):
        return out
    # Đọc `importers:` TRƯỚC `packages:` để phiên bản phụ thuộc trực tiếp thắng bản transitive trùng tên (vd. ajv).
    importers = data.get("importers")
    if isinstance(importers, dict):
        for imp in importers.values():
            if not isinstance(imp, dict):
                continue
            for sec in ("dependencies", "devDependencies", "optionalDependencies"):
                block = imp.get(sec)
                if isinstance(block, dict):
                    for pkg_name, meta in block.items():
                        raw_ver = str(meta.get("version") or "").split("(", 1)[0].strip() if isinstance(meta, dict) else ""
                        if raw_ver and not raw_ver.startswith(("link:", "file:")):
                            out.setdefault(str(pkg_name).lower(), _LockEntry(raw_ver, None))
    for section_name in ("packages", "snapshots"):
        section = data.get(section_name)
        if isinstance(section, dict):
            for key, meta in section.items():
                parsed = _extract_pnpm_pkg_key(str(key))
                if not parsed:
                    continue
                name, ver = parsed
                lic = _extract_license_text(meta.get("license")) if isinstance(meta, dict) else None
                existing = out.get(name)
                if existing is None:
                    out[name] = _LockEntry(ver or None, lic)
                elif existing.license is None and lic is not None:
                    out[name] = _LockEntry(existing.version, lic)
    return out


def _strip_jsonc(text: str) -> str:
    """Loại chú thích // và dấu phẩy thừa trong `bun.lock` JSONC mà không hỏng chuỗi URL (`https://`)."""
    out: list[str] = []
    in_str = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            nl = text.find("\n", i + 2)
            i = n if nl < 0 else nl
            continue
        out.append(ch)
        i += 1
    cleaned = "".join(out)
    return re.sub(r",(\s*[}\]])", r"\1", cleaned)


def _parse_bun_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = json.loads(_strip_jsonc(text))
    except ValueError:
        return out
    if not isinstance(data, dict):
        return out
    packages = data.get("packages")
    if isinstance(packages, dict):
        for pkg_key, entry in packages.items():
            if not isinstance(entry, list) or not entry or not isinstance(entry[0], str):
                continue
            ident = entry[0].strip()
            # Dạng `"@scope/pkg@1.2.3"` hoặc `"pkg@1.2.3"`
            parsed = _extract_pnpm_pkg_key(ident)
            if parsed:
                name, ver = parsed
                if ver and not ver.startswith(("workspace:", "file:")):
                    out.setdefault(name, _LockEntry(ver, None))
                    out.setdefault(str(pkg_key).lower(), _LockEntry(ver, None))
    return out


_YARN_HEADER_RE = re.compile(r"""^"?(@?[^@":,\s]+(?:/[^@":,\s]+)?)@""")
_YARN_VER_RE = re.compile(r"""^\s+version(?::\s*|\s+)["']?([^"'\s]+)["']?""")


def _parse_yarn_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    cur_pkg: str | None = None
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        if not line[0].isspace():
            if line.startswith("__metadata"):
                cur_pkg = None
                continue
            m = _YARN_HEADER_RE.match(line)
            cur_pkg = m.group(1).lower() if m else None
        elif cur_pkg is not None:
            vm = _YARN_VER_RE.match(line)
            if vm:
                out.setdefault(cur_pkg, _LockEntry(vm.group(1).strip(), None))
                cur_pkg = None
    return out


def _parse_toml_lock_packages(text: str, ecosystem: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return out
    pkgs = data.get("package") if isinstance(data, dict) else None
    if not isinstance(pkgs, list):
        return out
    for pkg in pkgs:
        if not isinstance(pkg, dict) or not pkg.get("name"):
            continue
        key = _norm_pkg_key(ecosystem, str(pkg["name"]))
        ver = str(pkg.get("version") or "").strip() or None
        lic = _extract_license_text(pkg.get("license"))
        out.setdefault(key, _LockEntry(ver, lic))
    return out


def _parse_go_sum(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            mod, ver = parts[0].strip(), parts[1].removesuffix("/go.mod").strip()
            out.setdefault(mod.lower(), _LockEntry(ver, None))
    return out


def _parse_composer_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = json.loads(text)
    except ValueError:
        return out
    if not isinstance(data, dict):
        return out
    for sec in ("packages", "packages-dev"):
        items = data.get(sec)
        if not isinstance(items, list):
            continue
        for pkg in items:
            if isinstance(pkg, dict) and pkg.get("name"):
                ver = str(pkg.get("version") or "").strip() or None
                lic = _extract_license_text(pkg.get("license"))
                out.setdefault(str(pkg["name"]).lower(), _LockEntry(ver, lic))
    return out


def _parse_gemfile_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    in_specs = False
    spec_re = re.compile(r"^\s{4}([A-Za-z0-9_.-]+)\s+\(([^)]+)\)")
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "specs:":
            in_specs = True
            continue
        if in_specs and not line.startswith(" "):
            in_specs = False
            continue
        if in_specs:
            m = spec_re.match(line)
            if m:
                out.setdefault(m.group(1).lower(), _LockEntry(m.group(2).strip(), None))
    return out


def _parse_pubspec_lock(text: str) -> dict[str, _LockEntry]:
    out: dict[str, _LockEntry] = {}
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return out
    pkgs = data.get("packages") if isinstance(data, dict) else None
    if not isinstance(pkgs, dict):
        return out
    for name, meta in pkgs.items():
        if isinstance(meta, dict):
            ver = str(meta.get("version") or "").strip() or None
            out.setdefault(str(name).lower(), _LockEntry(ver, None))
    return out


def _parse_lockfile(rel: str, text: str) -> tuple[str, dict[str, _LockEntry]]:
    name = posixpath.basename(rel).lower()
    if name == "package-lock.json":
        return "npm", _parse_package_lock(text)
    if name == "pnpm-lock.yaml":
        return "npm", _parse_pnpm_lock(text)
    if name == "bun.lock":
        return "npm", _parse_bun_lock(text)
    if name == "yarn.lock":
        return "npm", _parse_yarn_lock(text)
    if name in ("uv.lock", "poetry.lock"):
        return "pypi", _parse_toml_lock_packages(text, "pypi")
    if name == "cargo.lock":
        return "cargo", _parse_toml_lock_packages(text, "cargo")
    if name == "go.sum":
        return "go", _parse_go_sum(text)
    if name == "composer.lock":
        return "composer", _parse_composer_lock(text)
    if name == "gemfile.lock":
        return "rubygems", _parse_gemfile_lock(text)
    if name == "pubspec.lock":
        return "pub", _parse_pubspec_lock(text)
    return "", {}


def _parse_single_manifest(
    rel: str,
    text: str,
    *,
    root: Path | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[ManifestInfo | None, list[ManifestDependency]]:
    name = posixpath.basename(rel)
    low = name.lower()
    if low == "package.json":
        return _parse_package_json(text, rel)
    if low == "pnpm-workspace.yaml":
        return _parse_pnpm_workspace(text, rel)
    if low == "pyproject.toml":
        return _parse_pyproject(text, rel, root=root, keep_file=keep_file)
    if _REQ_FILE_RE.match(name):
        return _parse_requirements(text, rel)
    if low == "pubspec.yaml":
        return _parse_pubspec(text, rel)
    if low.endswith(".csproj"):
        return _parse_csproj(text, rel)
    if low == "pom.xml":
        return _parse_pom_xml(text, rel)
    if low in ("build.gradle", "build.gradle.kts"):
        return _parse_gradle(text, rel, name)
    if low == "build.sbt":
        return _parse_build_sbt(text, rel)
    if low == "module.bazel":
        return _parse_module_bazel(text, rel)
    if low == "go.mod":
        return _parse_go_mod(text, rel)
    if low == "composer.json":
        return _parse_composer_json(text, rel)
    if low == "gemfile":
        return _parse_gemfile(text, rel)
    if low == "cargo.toml":
        return _parse_cargo_toml(text, rel)
    if low == "package.swift":
        return _parse_package_swift(text, rel)
    return None, []


def _find_matching_lockfile(
    manifest_rel: str,
    ecosystem: str,
    lock_by_path: dict[str, tuple[str, dict[str, _LockEntry]]],
) -> tuple[str | None, dict[str, _LockEntry]]:
    preferred = _ECOSYSTEM_LOCKFILES.get(ecosystem, ())
    if not preferred:
        return None, {}
    cur_dir = posixpath.dirname(manifest_rel)
    while True:
        for lock_name in preferred:
            cand = f"{cur_dir}/{lock_name}" if cur_dir else lock_name
            if cand in lock_by_path:
                return cand, lock_by_path[cand][1]
        if not cur_dir:
            break
        cur_dir = posixpath.dirname(cur_dir)
    # Chỉ fallback sang lockfile ở gốc dự án (depth 0), tuyệt đối không gắn nhầm lockfile của thư mục con/fixture vào gốc.
    for lock_rel, (eco, entries) in sorted(lock_by_path.items()):
        if eco == ecosystem and "/" not in lock_rel:
            return lock_rel, entries
    return None, {}


def scan_manifests(
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> ManifestScanResult:
    """Quét và phân tích toàn bộ manifest + lockfile cục bộ trong `root` (0 gọi mạng)."""
    manifest_paths, lockfile_paths = _collect_candidates(root)
    catalogs = _extract_catalog_entries(root, manifest_paths, keep_file)

    lock_by_path: dict[str, tuple[str, dict[str, _LockEntry]]] = {}
    valid_lockfiles: list[str] = []
    for lock_rel in sorted(lockfile_paths):
        text = safe_read_repo_text(root, lock_rel, max_bytes=MAX_LOCKFILE_BYTES, keep_file=keep_file)
        if text is None:
            continue
        eco, parsed_lock = _parse_lockfile(lock_rel, text)
        if eco:
            lock_by_path[lock_rel] = (eco, parsed_lock)
            valid_lockfiles.append(lock_rel)

    manifests: list[ManifestInfo] = []
    dependencies: list[ManifestDependency] = []
    ecosystems_seen: set[str] = set()

    for rel in sorted(manifest_paths):
        text = safe_read_repo_text(root, rel, max_bytes=MAX_MANIFEST_BYTES, keep_file=keep_file)
        if text is None:
            continue
        info, deps = _parse_single_manifest(rel, text, root=root, keep_file=keep_file)
        if info is None:
            continue
        matched_lock, lock_entries = _find_matching_lockfile(rel, info.ecosystem, lock_by_path)
        if matched_lock:
            info = ManifestInfo(
                path=info.path,
                kind=info.kind,
                ecosystem=info.ecosystem,
                name=info.name,
                version=info.version,
                license=info.license,
                is_monorepo=info.is_monorepo,
                has_cli=info.has_cli,
                lockfile=matched_lock,
            )
        manifests.append(info)
        ecosystems_seen.add(info.ecosystem)
        for dep in deps:
            # Một manifest có thể khai báo phụ thuộc thuộc hệ sinh thái khác (vd. Gradle → maven).
            ecosystems_seen.add(dep.ecosystem)
            dep_ver = dep.version
            resolved_ver = dep.resolved_version
            if dep.ecosystem == "npm" and dep_ver.startswith("catalog:"):
                cat_name = dep_ver[len("catalog:"):].strip()
                cat_ver = catalogs.get((cat_name, dep.name.lower())) or catalogs.get(("", dep.name.lower()))
                if cat_ver:
                    dep_ver = cat_ver
            lock_hit = lock_entries.get(_norm_pkg_key(dep.ecosystem, dep.name))
            if lock_hit and lock_hit.version:
                resolved_ver = lock_hit.version
            elif resolved_ver is None and dep.version.startswith("catalog:") and dep_ver != dep.version:
                resolved_ver = dep_ver.lstrip("^~")
            lic = lock_hit.license if lock_hit and lock_hit.license else dep.license
            dependencies.append(
                ManifestDependency(
                    name=dep.name,
                    version=dep_ver,
                    resolved_version=resolved_ver,
                    license=lic,
                    ecosystem=dep.ecosystem,
                    manifest_file=dep.manifest_file,
                    is_dev=dep.is_dev,
                )
            )

    return ManifestScanResult(
        manifests=tuple(manifests),
        dependencies=tuple(dependencies),
        ecosystems=tuple(sorted(ecosystems_seen)),
        lockfiles=tuple(valid_lockfiles),
    )
