"""Hợp đồng liên repo theo 5 khóa `(protocol, namespace, method, path, version)` cho Graph chung (G042 / E07).

Nguyên tắc thiết kế & bảo mật:
- Khớp provider ↔ consumer trên 5 khóa `(protocol, namespace, method, path, version)` giữa các repo
  thành viên đang active trong `global.db` (`du_an_chung`).
- Hỗ trợ 4 loại bằng chứng thực chứng: `project_reference`, `external_import`, `scip_global`, `http_contract`.
- Tuyệt đối không gộp SCIP `local *` hay tài liệu/comment thiếu bằng chứng code.
- Kiểm tra danh sách thành viên active từ `global.db` tại thời điểm đọc ở mọi trang phân trang & cache;
  cache khóa theo chữ ký thành viên active + `(index_run_id, commit_sha)` + dấu vân tay `SourcePolicy`.
- Thu hồi thành viên hoặc chặn tệp bằng `SourcePolicy` có hiệu lực ngay với 0 rò tên repo hay tổng số cũ.
"""
from __future__ import annotations

import base64
import binascii
from collections import OrderedDict, defaultdict
from dataclasses import dataclass
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import threading
import time
from typing import Any

from nexgraph_engine.analysis.global_graph.link import (
    Member,
    imported_names,
    open_members,
    package_names,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.scip.proto_reader import (
    DEFINITION_ROLE,
    FORWARD_DEFINITION_ROLE,
    IMPORT_ROLE,
    READ_ACCESS_ROLE,
    SYNTAX_KIND_IDENTIFIER_FUNCTION,
    SYNTAX_KIND_IDENTIFIER_MACRO,
    WRITE_ACCESS_ROLE,
    iter_documents,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry

_MAX_CACHE_ENTRIES = 16
_MAX_MANIFEST_BYTES = 256 * 1024
_MAX_SOURCE_BYTES = 1024 * 1024
_CACHE_LOCK = threading.Lock()
_CONTRACTS_CACHE: OrderedDict[tuple[Any, ...], tuple[dict[str, Any], list[dict[str, Any]]]] = OrderedDict()

_ROUTE_QNAME_RE = re.compile(r"^__route__([A-Z]+)__(.+)$")
_PARAM_SEG_RE = re.compile(r"(?:\{[^}]*\}|:[\w-]+|<[^>]+>|\$\{[^}]+\})")
_HTTP_VER_PREFIX_RE = re.compile(r"^/(?:(api)/)?(v\d+(?:\.\d+)?)(/.*)$", re.IGNORECASE)
_NEST_VERSION_RE = re.compile(r"""@Version\s*\(\s*(?:\[\s*)?['"](\d+(?:\.\d+)?|v\d+(?:\.\d+)?)['"]""")
_CTRL_VERSION_RE = re.compile(r"""@Controller\s*\(\s*\{[^}]*\bversion\s*:\s*['"](\d+(?:\.\d+)?|v\d+(?:\.\d+)?)['"]""")
_HEADER_VER_RE = re.compile(r"""['"](?:x-api-version|accept-version|api-version)['"]\s*:\s*['"]([^'"]+)['"]""", re.IGNORECASE)
_SEMVER_RE = re.compile(r"(?:^|[^\d])v?(\d+)\.(\d+)(?:\.(\d+))?")
_MAJOR_VER_RE = re.compile(r"^v?(\d+)$", re.IGNORECASE)
_JSONC_LINE_COMMENT_RE = re.compile(r"(?m)//[^\n]*$")
_JSONC_BLOCK_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_CALL_SITE_RE_TMPL = r"(?<![\w.])(?:new\s+)?{name}\s*\("
_VALID_STATUS_FILTER = frozenset({"matched", "candidate", "version_mismatch", "unmatched"})
_STATUS_ORDER = {"matched": 0, "candidate": 1, "version_mismatch": 2, "unmatched": 3}
_DOC_EXTENSIONS = frozenset({".md", ".mdx", ".rst", ".txt", ".adoc"})
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _ContractEndpoint:
    role: str  # "provider" | "consumer"
    project_id: str
    protocol: str
    namespace: str
    method: str
    path: str
    version: str
    evidence_kind: str
    confidence: str
    file: str | None
    line: int | None
    symbol_id: str | None
    reason: str

    @property
    def key(self) -> tuple[str, str, str, str, str]:
        return (self.protocol, self.namespace, self.method, self.path, self.version)

    @property
    def unversioned_key(self) -> tuple[str, str, str, str]:
        return (self.protocol, self.namespace, self.method, self.path)


@dataclass(frozen=True)
class _MemberSnapshot:
    member: Member
    index_run_id: int | None
    commit_sha: str | None
    completed_at: int | None
    policy: SourcePolicy
    policy_fingerprint: str
    pkg_names: frozenset[str]
    pkg_version: str
    deps: dict[str, str]
    git_head: str | None


def invalidate_contracts_cache() -> None:
    """Xoá bộ nhớ đệm hợp đồng liên repo (dùng khi kiểm thử hoặc ép tính lại)."""
    with _CACHE_LOCK:
        _CONTRACTS_CACHE.clear()


def _normalize_version(raw: str | None) -> str:
    if raw is None:
        return "unversioned"
    text = str(raw).strip()
    if not text or text in (".", "*", "latest", "workspace:*"):
        return "unversioned"
    m_maj = _MAJOR_VER_RE.fullmatch(text)
    if m_maj:
        return f"v{int(m_maj.group(1))}"
    m_sem = _SEMVER_RE.search(text)
    if m_sem:
        major = int(m_sem.group(1))
        minor = int(m_sem.group(2))
        if major == 0:
            return f"v0.{minor}"
        return f"v{major}"
    return text.lower()


def _read_safe_text(root: Path, rel: str, policy: SourcePolicy, *, for_model: bool, max_bytes: int = _MAX_SOURCE_BYTES) -> str | None:
    if rel == EXTERNAL_FILE:
        return None
    if for_model and not policy.allows(rel):
        return None
    try:
        _, text = read_contained_text(root, rel, max_bytes=max_bytes)
        return text
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError, ValueError):
        return None


def _read_git_head_sha(root: Path) -> str | None:
    git_dir = root / ".git"
    head = git_dir / "HEAD"
    try:
        if not head.is_file() or head.is_symlink():
            return None
        val = head.read_text(encoding="utf-8", errors="replace").strip()
        if val.startswith("ref: "):
            ref_path = git_dir / val[5:].strip()
            if ref_path.is_file() and not ref_path.is_symlink():
                return ref_path.read_text(encoding="utf-8", errors="replace").strip()
            return None
        return val if len(val) >= 40 else None
    except OSError:
        return None


def _policy_fingerprint(root: Path, exclude: list[str], for_model: bool) -> str:
    h = hashlib.sha256()
    h.update(b"1:" if for_model else b"0:")
    h.update(json.dumps(exclude, sort_keys=True).encode("utf-8"))
    skip_dirs = {".git", ".nexgraph", "node_modules", "dist", "build", ".venv", "venv"}
    stack: list[tuple[Path, str, int]] = [(root, "", 0)]
    ig_entries: list[str] = []
    while stack:
        cur_dir, prefix, depth = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            if entry.name == ".gitignore":
                rel = f"{prefix}/.gitignore" if prefix else ".gitignore"
                try:
                    st = entry.stat(follow_symlinks=False)
                    ig_entries.append(f"{rel}:{st.st_size}:{st.st_mtime_ns}")
                except OSError:
                    pass
            elif depth < 3 and entry.name not in skip_dirs:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        sub_rel = f"{prefix}/{entry.name}" if prefix else entry.name
                        stack.append((Path(entry.path), sub_rel, depth + 1))
                except OSError:
                    pass
    for item in sorted(ig_entries):
        h.update(f"|{item}".encode())
    return h.hexdigest()[:20]


def _read_package_manifest(
    root: Path,
    policy: SourcePolicy,
    *,
    for_model: bool,
) -> tuple[frozenset[str], str, dict[str, str]]:
    """Đọc tên gói, phiên bản và dependencies từ `package.json` / `pyproject.toml` nếu được `SourcePolicy` cho phép."""
    names: set[str] = set()
    version = "unversioned"
    deps: dict[str, str] = {}

    pkg_text = _read_safe_text(root, "package.json", policy, for_model=for_model, max_bytes=_MAX_MANIFEST_BYTES)
    if pkg_text is not None:
        try:
            data = json.loads(pkg_text)
        except ValueError:
            data = None
        if isinstance(data, dict):
            raw_name = data.get("name")
            if isinstance(raw_name, str) and raw_name.strip():
                names.add(raw_name.strip())
            raw_ver = data.get("version")
            if isinstance(raw_ver, str) and raw_ver.strip():
                version = _normalize_version(raw_ver)
            for section in ("dependencies", "peerDependencies", "devDependencies"):
                sec = data.get(section)
                if isinstance(sec, dict):
                    for dep_name, dep_ver in sec.items():
                        if isinstance(dep_name, str) and isinstance(dep_ver, str) and dep_name not in deps:
                            deps[dep_name.strip()] = _normalize_version(dep_ver)

    if not names:
        py_text = _read_safe_text(root, "pyproject.toml", policy, for_model=for_model, max_bytes=_MAX_MANIFEST_BYTES)
        if py_text is not None:
            m_name = re.search(r'(?m)^\s*name\s*=\s*["\']([^"\']+)["\']', py_text)
            if m_name:
                raw_py = m_name.group(1).strip()
                names.add(raw_py)
                names.add(raw_py.replace("-", "_"))
            m_ver = re.search(r'(?m)^\s*version\s*=\s*["\']([^"\']+)["\']', py_text)
            if m_ver and version == "unversioned":
                version = _normalize_version(m_ver.group(1))

    if not names:
        # Không lộ tên package khi package.json bị SourcePolicy chặn, chỉ fallback khi không có manifest bị chặn.
        pkg_blocked = for_model and (root / "package.json").is_file() and not policy.allows("package.json")
        if not pkg_blocked:
            names.update(package_names(root))
    return frozenset(names), version, deps


def _snapshot_member(m: Member, *, for_model: bool) -> _MemberSnapshot:
    store = GraphStore(m.conn)
    row = m.conn.execute(
        "SELECT ma_lan, ket_thuc_luc, commit_sha FROM lan_lap_chi_muc"
        " WHERE trang_thai = 'hoan_tat' ORDER BY ma_lan DESC LIMIT 1"
    ).fetchone()
    run_id = int(row["ma_lan"]) if row and row["ma_lan"] is not None else None
    completed_at = int(row["ket_thuc_luc"]) if row and row["ket_thuc_luc"] is not None else None
    commit_sha = str(row["commit_sha"]) if row and row["commit_sha"] else None
    exclude = store.last_exclude()
    policy = SourcePolicy(m.info.path, exclude)
    fp = _policy_fingerprint(m.info.path, exclude, for_model)
    pkg_names, pkg_version, deps = _read_package_manifest(m.info.path, policy, for_model=for_model)
    return _MemberSnapshot(
        member=m,
        index_run_id=run_id,
        commit_sha=commit_sha,
        completed_at=completed_at,
        policy=policy,
        policy_fingerprint=fp,
        pkg_names=pkg_names,
        pkg_version=pkg_version,
        deps=deps,
        git_head=_read_git_head_sha(m.info.path),
    )


def _canon_http_path(raw: str) -> str:
    path = raw.strip().split("?", 1)[0].split("#", 1)[0]
    path = re.sub(r"^https?://[^/]+", "", path, flags=re.IGNORECASE)
    if not path.startswith("/"):
        path = "/" + path
    path = re.sub(r"/{2,}", "/", path)
    path = _PARAM_SEG_RE.sub("{}", path)
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/")
    return path.lower()


def _parse_route_identity(qname: str, label: str) -> tuple[str, str] | None:
    m = _ROUTE_QNAME_RE.match(qname or "")
    if m:
        return m.group(1).upper(), _canon_http_path(m.group(2))
    parts = (label or "").strip().split(None, 1)
    if len(parts) == 2 and parts[0].isalpha():
        return parts[0].upper(), _canon_http_path(parts[1])
    if parts and parts[0].startswith("/"):
        return "ANY", _canon_http_path(parts[0])
    return None


def _split_http_namespace_and_version(canon_path: str, explicit_ver: str | None = None) -> tuple[str, str, str]:
    """Tách `(namespace, normalized_path, version)` từ đường dẫn HTTP chuẩn hoá."""
    m = _HTTP_VER_PREFIX_RE.match(canon_path)
    if m:
        ns = "api" if m.group(1) else "http"
        ver = _normalize_version(m.group(2))
        rest = m.group(3) or "/"
        return ns, rest, ver
    if canon_path.startswith("/api/"):
        ns = "api"
        rest = canon_path[4:] or "/"
    else:
        ns = "http"
        rest = canon_path
    ver = _normalize_version(explicit_ver) if explicit_ver else "unversioned"
    return ns, rest, ver


def _file_allowed(snap: _MemberSnapshot, rel_file: str | None, *, for_model: bool) -> bool:
    if rel_file is None:
        return True
    if rel_file == EXTERNAL_FILE:
        return False
    return not for_model or snap.policy.allows(rel_file)


def _extract_http_version_from_file(
    snap: _MemberSnapshot,
    rel_file: str | None,
    line_hint: int | None,
    *,
    is_provider: bool,
    for_model: bool,
) -> str | None:
    if not rel_file:
        return None
    text = _read_safe_text(snap.member.info.path, rel_file, snap.policy, for_model=for_model)
    if not text:
        return None
    lines = text.splitlines()
    if line_hint and 1 <= line_hint <= len(lines):
        lo = max(0, line_hint - 8)
        hi = min(len(lines), line_hint + 8)
        window = "\n".join(lines[lo:hi])
    else:
        window = text[:4000]
    if is_provider:
        for pat in (_NEST_VERSION_RE, _CTRL_VERSION_RE):
            m = pat.search(window)
            if m:
                return _normalize_version(m.group(1))
        m_ctrl = _CTRL_VERSION_RE.search(text[:4000])
        if m_ctrl:
            return _normalize_version(m_ctrl.group(1))
    else:
        m_hdr = _HEADER_VER_RE.search(window)
        if m_hdr:
            return _normalize_version(m_hdr.group(1))
    return None


def _collect_http_endpoints(snap: _MemberSnapshot, *, for_model: bool) -> list[_ContractEndpoint]:
    endpoints: list[_ContractEndpoint] = []
    conn = snap.member.conn
    pid = snap.member.project_id

    for r in conn.execute(
        "SELECT nh.id_nut, nh.dong_bat_dau, th.duong_dan_tuong_doi AS hfile,"
        "       nr.ten_day_du, nr.nhan, tr.duong_dan_tuong_doi AS rfile, c.dong_bang_chung"
        " FROM canh c"
        " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
        " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep tr ON tr.ma_tep = nr.ma_tep"
        " WHERE c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route'"
        " ORDER BY th.duong_dan_tuong_doi, nh.dong_bat_dau, nh.id_nut"
    ):
        hfile = r["hfile"] or r["rfile"]
        if not _file_allowed(snap, hfile, for_model=for_model) or not _file_allowed(snap, r["rfile"], for_model=for_model):
            continue
        parsed = _parse_route_identity(str(r["ten_day_du"]), str(r["nhan"]))
        if parsed is None:
            continue
        method, canon_path = parsed
        line_no = r["dong_bang_chung"] or r["dong_bat_dau"]
        explicit_ver = _extract_http_version_from_file(snap, hfile, line_no, is_provider=True, for_model=for_model)
        ns, norm_path, ver = _split_http_namespace_and_version(canon_path, explicit_ver)
        endpoints.append(
            _ContractEndpoint(
                role="provider",
                project_id=pid,
                protocol="http",
                namespace=ns,
                method=method,
                path=norm_path,
                version=ver,
                evidence_kind="http_contract",
                confidence="EXTRACTED",
                file=hfile,
                line=int(line_no) if line_no is not None else None,
                symbol_id=str(r["id_nut"]),
                reason="handler_handles_route",
            )
        )

    for r in conn.execute(
        "SELECT nc.id_nut, nc.dong_bat_dau, tc.duong_dan_tuong_doi AS cfile,"
        "       nr.ten_day_du, nr.nhan, tr.duong_dan_tuong_doi AS rfile, c.dong_bang_chung"
        " FROM canh c"
        " JOIN nut nc ON nc.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep tc ON tc.ma_tep = nc.ma_tep"
        " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep tr ON tr.ma_tep = nr.ma_tep"
        " WHERE c.loai_canh = 'HTTP_CALLS' AND nr.loai_nut = 'route'"
        " ORDER BY tc.duong_dan_tuong_doi, c.dong_bang_chung, nc.id_nut"
    ):
        cfile = r["cfile"] or r["rfile"]
        if not _file_allowed(snap, cfile, for_model=for_model) or not _file_allowed(snap, r["rfile"], for_model=for_model):
            continue
        parsed = _parse_route_identity(str(r["ten_day_du"]), str(r["nhan"]))
        if parsed is None:
            continue
        method, canon_path = parsed
        line_no = r["dong_bang_chung"] or r["dong_bat_dau"]
        explicit_ver = _extract_http_version_from_file(snap, cfile, line_no, is_provider=False, for_model=for_model)
        ns, norm_path, ver = _split_http_namespace_and_version(canon_path, explicit_ver)
        endpoints.append(
            _ContractEndpoint(
                role="consumer",
                project_id=pid,
                protocol="http",
                namespace=ns,
                method=method,
                path=norm_path,
                version=ver,
                evidence_kind="http_contract",
                confidence="INFERRED",
                file=cfile,
                line=int(line_no) if line_no is not None else None,
                symbol_id=str(r["id_nut"]),
                reason="client_http_calls_route",
            )
        )

    return endpoints


def _load_tsconfig_references(snap: _MemberSnapshot, *, for_model: bool) -> list[Path]:
    """Đọc `references` trong `tsconfig.json` (khi được `SourcePolicy` cho phép)."""
    text = _read_safe_text(snap.member.info.path, "tsconfig.json", snap.policy, for_model=for_model, max_bytes=_MAX_MANIFEST_BYTES)
    if not text:
        return []
    cleaned = _JSONC_BLOCK_COMMENT_RE.sub("", text)
    cleaned = _JSONC_LINE_COMMENT_RE.sub("", cleaned)
    try:
        data = json.loads(cleaned)
    except ValueError:
        return []
    if not isinstance(data, dict) or not isinstance(data.get("references"), list):
        return []
    out: list[Path] = []
    root = snap.member.info.path.resolve()
    for item in data["references"]:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            continue
        raw_ref = item["path"].strip()
        if not raw_ref:
            continue
        try:
            target = (root / raw_ref).resolve()
            if target.is_file():
                target = target.parent
            out.append(target)
        except (OSError, RuntimeError, ValueError):
            continue
    return out


def _collect_project_reference_endpoints(
    snapshots: list[_MemberSnapshot],
    *,
    for_model: bool,
) -> list[_ContractEndpoint]:
    """Nối `tsconfig.json` `references` CHỈ giữa các thành viên đang active."""
    by_root: dict[Path, _MemberSnapshot] = {s.member.info.path.resolve(): s for s in snapshots}
    endpoints: list[_ContractEndpoint] = []
    referenced_targets: set[str] = set()

    for consumer in snapshots:
        for ref_root in _load_tsconfig_references(consumer, for_model=for_model):
            provider = by_root.get(ref_root)
            if provider is None or provider.member.project_id == consumer.member.project_id:
                continue
            if for_model and (provider.member.info.path / "tsconfig.json").is_file() and not provider.policy.allows("tsconfig.json"):
                continue
            if not provider.pkg_names:
                continue
            ns = sorted(provider.pkg_names)[0]
            dep_ver = consumer.deps.get(ns) or provider.pkg_version
            endpoints.append(
                _ContractEndpoint(
                    role="consumer",
                    project_id=consumer.member.project_id,
                    protocol="dto",
                    namespace=ns,
                    method="PROJECT_REF",
                    path=ns,
                    version=dep_ver,
                    evidence_kind="project_reference",
                    confidence="EXTRACTED",
                    file="tsconfig.json",
                    line=1,
                    symbol_id=None,
                    reason="tsconfig_project_reference",
                )
            )
            referenced_targets.add(provider.member.project_id)

    for provider in snapshots:
        if provider.member.project_id not in referenced_targets or not provider.pkg_names:
            continue
        ns = sorted(provider.pkg_names)[0]
        anchor_file = "tsconfig.json" if (provider.member.info.path / "tsconfig.json").is_file() else "package.json"
        if not _file_allowed(provider, anchor_file, for_model=for_model):
            continue
        endpoints.append(
            _ContractEndpoint(
                role="provider",
                project_id=provider.member.project_id,
                protocol="dto",
                namespace=ns,
                method="PROJECT_REF",
                path=ns,
                version=provider.pkg_version,
                evidence_kind="project_reference",
                confidence="EXTRACTED",
                file=anchor_file,
                line=1,
                symbol_id=None,
                reason="tsconfig_composite_provider",
            )
        )

    return endpoints


def _collect_external_import_endpoints(
    snapshots: list[_MemberSnapshot],
    *,
    for_model: bool,
) -> list[_ContractEndpoint]:
    """Thu provider exports + consumer external imports theo tên gói & phiên bản manifest."""
    endpoints: list[_ContractEndpoint] = []
    known_pkgs: set[str] = {name for s in snapshots for name in s.pkg_names}

    for snap in snapshots:
        conn = snap.member.conn
        pid = snap.member.project_id
        # 1) Provider exported top-level / class / type / method symbols
        if snap.pkg_names:
            rows = conn.execute(
                "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
                " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.loai_nut IN ('function', 'method', 'class', 'interface', 'type', 'enum', 'mixin')"
                "   AND n.la_kiem_thu = 0"
                " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut"
            ).fetchall()
            for r in rows:
                rel = str(r["file"])
                if not _file_allowed(snap, rel, for_model=for_model):
                    continue
                if Path(rel).suffix.lower() in _DOC_EXTENSIONS:
                    continue
                kind = str(r["loai_nut"])
                label = str(r["nhan"]).removesuffix("()").lstrip(".")
                if not label:
                    continue
                is_type = kind in ("class", "interface", "type", "enum", "mixin")
                proto = "dto" if is_type else "rpc"
                meth = "TYPE" if is_type else "CALL"
                for pkg in sorted(snap.pkg_names):
                    endpoints.append(
                        _ContractEndpoint(
                            role="provider",
                            project_id=pid,
                            protocol=proto,
                            namespace=pkg,
                            method=meth,
                            path=label,
                            version=snap.pkg_version,
                            evidence_kind="external_import",
                            confidence="EXTRACTED",
                            file=rel,
                            line=int(r["dong_bat_dau"]) if r["dong_bat_dau"] is not None else None,
                            symbol_id=str(r["id_nut"]),
                            reason="exported_symbol",
                        )
                    )

        # 2) Consumer imports from external packages belonging to active peers
        file_rows = conn.execute(
            "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu FROM tep"
            " WHERE ngon_ngu IN ('typescript', 'javascript', 'python')"
            " ORDER BY duong_dan_tuong_doi"
        ).fetchall()
        for frow in file_rows:
            rel = str(frow["duong_dan_tuong_doi"])
            lang = str(frow["ngon_ngu"])
            if not _file_allowed(snap, rel, for_model=for_model):
                continue
            text = _read_safe_text(snap.member.info.path, rel, snap.policy, for_model=for_model)
            if not text:
                continue
            imp = imported_names(text, lang)
            if not imp:
                continue
            js = lang in ("typescript", "javascript")
            for local_name, (module, exported) in imp.items():
                if module.startswith("."):
                    continue
                matched_pkgs = [p for p in known_pkgs if module == p or module.startswith(p + ("/" if js else "."))]
                if not matched_pkgs:
                    continue
                if not re.search(_CALL_SITE_RE_TMPL.format(name=re.escape(local_name)), text) and not re.search(
                    rf"\b{re.escape(local_name)}\b", text
                ):
                    continue
                dep_ver = "unversioned"
                for mp in matched_pkgs:
                    if mp in snap.deps:
                        dep_ver = snap.deps[mp]
                        break
                is_type_hint = bool(re.search(rf":\s*{re.escape(local_name)}\b|\bnew\s+{re.escape(local_name)}\s*\(", text))
                proto = "dto" if is_type_hint else "rpc"
                meth = "TYPE" if is_type_hint else "CALL"
                for mp in sorted(matched_pkgs):
                    if mp in snap.pkg_names:
                        continue
                    endpoints.append(
                        _ContractEndpoint(
                            role="consumer",
                            project_id=pid,
                            protocol=proto,
                            namespace=mp,
                            method=meth,
                            path=exported,
                            version=dep_ver,
                            evidence_kind="external_import",
                            confidence="EXTRACTED" if dep_ver != "unversioned" else "INFERRED",
                            file=rel,
                            line=1,
                            symbol_id=None,
                            reason="external_package_import",
                        )
                    )

    return endpoints


def _parse_scip_global_symbol(symbol: str) -> tuple[str, str, str, str, str] | None:
    """Giải mã global SCIP symbol `<scheme> <manager> <pkg> <ver> <descriptors>`.

    Tuyệt đối từ chối `local *` hoặc symbol thiếu package/version/descriptor.
    """
    if not symbol or symbol.startswith("local "):
        return None
    parts = symbol.split(" ", 4)
    if len(parts) < 5:
        return None
    _scheme, _manager, pkg, ver, desc = parts
    if not pkg or pkg == "." or not ver or ver == "." or not desc:
        return None
    clean_desc = desc.rstrip(".#").split("/")[-1].removesuffix("()")
    if not clean_desc:
        return None
    is_callable = desc.endswith("().") or desc.endswith(")")
    proto = "rpc" if is_callable else "dto"
    meth = "CALL" if is_callable else "TYPE"
    return proto, pkg, meth, clean_desc, _normalize_version(ver)


def _collect_scip_global_endpoints(
    snap: _MemberSnapshot,
    *,
    for_model: bool,
    warnings: list[str] | None = None,
) -> list[_ContractEndpoint]:
    """Thu hợp đồng SCIP global có bằng chứng tệp code hợp lệ; bỏ qua `local *` và doc."""
    scip_path = snap.member.info.path / "index.scip"
    if not scip_path.is_file() or scip_path.is_symlink():
        return []
    if for_model and not snap.policy.allows("index.scip"):
        return []
    indexed_files = {
        str(r[0]): str(r[1])
        for r in snap.member.conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep WHERE duong_dan_tuong_doi <> '<external>'"
        )
    }
    endpoints: list[_ContractEndpoint] = []
    seen: set[tuple[str, str, str, str, str, str]] = set()
    try:
        for doc in iter_documents(scip_path):
            rel = doc.relative_path
            if not rel or rel not in indexed_files:
                continue
            if Path(rel).suffix.lower() in _DOC_EXTENSIONS or indexed_files[rel] in ("markdown", "text"):
                continue
            if not _file_allowed(snap, rel, for_model=for_model):
                continue
            for occ in doc.occurrences:
                parsed = _parse_scip_global_symbol(occ.symbol)
                if parsed is None:
                    continue
                proto, pkg, meth, sym_path, ver = parsed
                line_1b = (occ.range[0] + 1) if occ.range else None
                if (occ.roles & DEFINITION_ROLE) and not (occ.roles & FORWARD_DEFINITION_ROLE):
                    role = "provider"
                elif (occ.roles & (IMPORT_ROLE | READ_ACCESS_ROLE | WRITE_ACCESS_ROLE)) or occ.syntax_kind in (
                    SYNTAX_KIND_IDENTIFIER_FUNCTION,
                    SYNTAX_KIND_IDENTIFIER_MACRO,
                ):
                    role = "consumer"
                else:
                    continue
                dedup = (role, proto, pkg, meth, sym_path, ver)
                if dedup in seen:
                    continue
                seen.add(dedup)
                endpoints.append(
                    _ContractEndpoint(
                        role=role,
                        project_id=snap.member.project_id,
                        protocol=proto,
                        namespace=pkg,
                        method=meth,
                        path=sym_path,
                        version=ver,
                        evidence_kind="scip_global",
                        confidence="EXTRACTED",
                        file=rel,
                        line=line_1b,
                        symbol_id=occ.symbol,
                        reason="scip_global_definition" if role == "provider" else "scip_global_reference",
                    )
                )
    except (OSError, ValueError) as exc:
        logger.warning(
            "Không đọc được index.scip của dự án %s (%s)",
            snap.member.project_id,
            type(exc).__name__,
        )
        if warnings is not None:
            warnings.append(
                f"Không đọc được tệp index.scip của kho '{snap.member.info.name}'; đã bỏ qua bằng chứng SCIP của kho này."
            )
        return []
    return endpoints


def _contract_id(
    provider_project_id: str,
    key: tuple[str, str, str, str, str],
    evidence_kind: str,
) -> str:
    raw = "|".join([provider_project_id, *key, evidence_kind])
    return "ctr_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _encode_cursor(sig_hash: str, offset: int) -> str:
    payload = json.dumps({"s": sig_hash, "o": offset}, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_cursor(raw_cursor: str) -> tuple[str, int]:
    try:
        padded = raw_cursor + "=" * (-len(raw_cursor) % 4)
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        obj = json.loads(decoded.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, binascii.Error) as exc:
        raise ApiError(400, "invalid_cursor", "Con trỏ phân trang không hợp lệ") from exc
    if not isinstance(obj, dict) or not isinstance(obj.get("s"), str) or not isinstance(obj.get("o"), int) or obj["o"] < 0:
        raise ApiError(400, "invalid_cursor", "Con trỏ phân trang không hợp lệ")
    return obj["s"], obj["o"]


def _match_contracts(
    snapshots: list[_MemberSnapshot],
    endpoints: list[_ContractEndpoint],
    *,
    now_sec: int,
) -> list[dict[str, Any]]:
    snap_by_pid = {s.member.project_id: s for s in snapshots}
    providers = [e for e in endpoints if e.role == "provider"]
    consumers = [e for e in endpoints if e.role == "consumer"]

    # Khử trùng lặp provider/consumer cùng dự án & cùng 5 khóa & cùng loại bằng chứng
    uniq_providers: dict[tuple[str, tuple[str, str, str, str, str], str], _ContractEndpoint] = {}
    for p in providers:
        uniq_providers.setdefault((p.project_id, p.key, p.evidence_kind), p)
    uniq_consumers: dict[tuple[str, tuple[str, str, str, str, str], str], _ContractEndpoint] = {}
    for c in consumers:
        uniq_consumers.setdefault((c.project_id, c.key, c.evidence_kind), c)

    cons_by_exact: dict[tuple[str, str, str, str, str], list[_ContractEndpoint]] = defaultdict(list)
    cons_by_unver: dict[tuple[str, str, str, str], list[_ContractEndpoint]] = defaultdict(list)
    cons_http_by_mp: dict[tuple[str, str], list[_ContractEndpoint]] = defaultdict(list)
    for c in uniq_consumers.values():
        cons_by_exact[c.key].append(c)
        cons_by_unver[c.unversioned_key].append(c)
        if c.protocol == "http":
            cons_http_by_mp[(c.method, c.path)].append(c)

    exact_provider_counts: dict[tuple[str, str, str, str, str], set[str]] = defaultdict(set)
    for p in uniq_providers.values():
        exact_provider_counts[p.key].add(p.project_id)

    items: list[dict[str, Any]] = []
    for p in uniq_providers.values():
        psnap = snap_by_pid[p.project_id]
        age_ms = max(0, (now_sec - psnap.completed_at) * 1000) if psnap.completed_at is not None else None
        exact_c = [c for c in cons_by_exact.get(p.key, ()) if c.project_id != p.project_id]
        same_unver = [c for c in cons_by_unver.get(p.unversioned_key, ()) if c.project_id != p.project_id]

        matched_c: list[_ContractEndpoint] = []
        status = "unmatched"
        confidence = p.confidence
        reason = "no_active_consumer"

        if exact_c:
            matched_c = exact_c
            status = "matched"
            multi_provider = len(exact_provider_counts[p.key]) > 1
            confidence = "AMBIGUOUS" if (multi_provider and p.protocol == "http") else p.confidence
            reason = f"exact_5key_match:{p.evidence_kind}"
        else:
            cand_c = [
                c
                for c in same_unver
                if (c.version == "unversioned" or p.version == "unversioned")
            ]
            if not cand_c and p.protocol == "http":
                cand_c = [
                    c
                    for c in cons_http_by_mp.get((p.method, p.path), ())
                    if c.project_id != p.project_id
                    and (c.version == p.version or c.version == "unversioned" or p.version == "unversioned")
                ]
            if cand_c:
                matched_c = cand_c
                status = "candidate"
                confidence = "INFERRED"
                reason = "unversioned_or_namespace_candidate"
            else:
                mismatch_c = [
                    c
                    for c in same_unver
                    if c.version != "unversioned" and p.version != "unversioned" and c.version != p.version
                ]
                if not mismatch_c and p.protocol == "http":
                    mismatch_c = [
                        c
                        for c in cons_http_by_mp.get((p.method, p.path), ())
                        if c.project_id != p.project_id
                        and c.version != "unversioned"
                        and p.version != "unversioned"
                        and c.version != p.version
                    ]
                if mismatch_c:
                    status = "version_mismatch"
                    confidence = "AMBIGUOUS"
                    reason = "version_mismatch"

        consumer_ids = sorted({c.project_id for c in matched_c})
        items.append(
            {
                "id": _contract_id(p.project_id, p.key, p.evidence_kind),
                "protocol": p.protocol,
                "namespace": p.namespace,
                "method": p.method,
                "path": p.path,
                "version": p.version,
                "provider_project_id": p.project_id,
                "consumer_project_ids": consumer_ids,
                "status": status,
                "evidence_kind": p.evidence_kind,
                "provider_index_age_ms": age_ms,
                "confidence": confidence,
                "match_reason": reason,
                "provider_anchor": {
                    "project_id": p.project_id,
                    "file": p.file,
                    "line": p.line,
                    "symbol_id": p.symbol_id,
                },
                "consumer_anchors": [
                    {
                        "project_id": c.project_id,
                        "file": c.file,
                        "line": c.line,
                        "symbol_id": c.symbol_id,
                    }
                    for c in sorted(matched_c, key=lambda x: (x.project_id, x.file or "", x.line or 0))
                ],
            }
        )

    items.sort(
        key=lambda it: (
            _STATUS_ORDER.get(it["status"], 9),
            it["protocol"],
            it["namespace"],
            it["method"],
            it["path"],
            it["version"],
            it["provider_project_id"],
            it["id"],
        )
    )
    return items


def _stale_warning_for_snapshots(snapshots: list[_MemberSnapshot]) -> str | None:
    stale_active = [
        s.member.info.name
        for s in snapshots
        if s.git_head and s.commit_sha and s.git_head != s.commit_sha
    ]
    if not stale_active:
        return None
    return f"Chỉ mục của {', '.join(sorted(stale_active))} có thể cũ hơn HEAD hiện tại."


def _compute_all_contracts(
    snapshots: list[_MemberSnapshot],
    *,
    for_model: bool,
    include_unmatched: bool,
    skipped_count: int = 0,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    endpoints: list[_ContractEndpoint] = []
    warnings: list[str] = []
    if skipped_count > 0:
        warnings.append(
            f"Có {skipped_count} kho thành viên chưa sẵn sàng hoặc không mở được chỉ mục nên đã được bỏ qua."
        )
    for s in snapshots:
        endpoints.extend(_collect_http_endpoints(s, for_model=for_model))
        endpoints.extend(_collect_scip_global_endpoints(s, for_model=for_model, warnings=warnings))
    endpoints.extend(_collect_project_reference_endpoints(snapshots, for_model=for_model))
    endpoints.extend(_collect_external_import_endpoints(snapshots, for_model=for_model))

    now_sec = int(time.time())
    all_items = _match_contracts(snapshots, endpoints, now_sec=now_sec)
    if not include_unmatched:
        all_items = [it for it in all_items if it["status"] != "unmatched"]

    stale_head_warning = _stale_warning_for_snapshots(snapshots)
    if stale_head_warning:
        warnings.append(stale_head_warning)

    meta = {
        "active_project_ids": sorted(s.member.project_id for s in snapshots),
        "warnings": list(dict.fromkeys(warnings)),
    }
    return meta, all_items


def _filter_items(
    items: list[dict[str, Any]],
    *,
    protocol: str | None = None,
    status: str | None = None,
    repo_id: str | None = None,
    q: str | None = None,
) -> list[dict[str, Any]]:
    proto_f = protocol.strip().lower() if protocol and protocol.strip() else None
    status_f = status.strip().lower() if status and status.strip() else None
    if status_f and status_f not in _VALID_STATUS_FILTER:
        raise ApiError(400, "bad_status", f"Trạng thái hợp đồng không hợp lệ: {status_f}")
    repo_f = repo_id.strip() if repo_id and repo_id.strip() else None
    q_f = q.strip().lower() if q and q.strip() else None

    out: list[dict[str, Any]] = []
    for it in items:
        if proto_f and it["protocol"].lower() != proto_f:
            continue
        if status_f and it["status"] != status_f:
            continue
        if repo_f and it["provider_project_id"] != repo_f and repo_f not in it["consumer_project_ids"]:
            continue
        if q_f:
            hay = " ".join([it["protocol"], it["namespace"], it["method"], it["path"], it["version"], it["evidence_kind"]]).lower()
            if q_f not in hay:
                continue
        out.append(it)
    return out


def list_global_contracts(
    data_dir: Path,
    registry: ProjectRegistry,
    *,
    project_ids: list[str] | None = None,
    cursor: str | None = None,
    limit: int = 50,
    protocol: str | None = None,
    status: str | None = None,
    repo_id: str | None = None,
    include_unmatched: bool = False,
    for_model: bool = True,
    q: str | None = None,
) -> dict[str, Any]:
    """Liệt kê hợp đồng liên repo có phân trang cursor và kiểm tra thu hồi thành viên / `SourcePolicy` tại thời điểm đọc."""
    safe_limit = max(1, min(int(limit), 500))
    # Luôn kiểm tra danh sách thành viên active từ global.db tại thời điểm đọc (kể cả mọi trang phân trang & cache).
    with open_members(data_dir, registry, project_ids) as (members, skipped):
        snapshots = [_snapshot_member(m, for_model=for_model) for m in members]
        snapshots.sort(key=lambda s: s.member.project_id)
        sig_tuple = tuple(
            (s.member.project_id, s.index_run_id, s.commit_sha, s.policy_fingerprint)
            for s in snapshots
        )
        skipped_tuple = tuple(sorted(skipped))
        sig_hash = hashlib.sha256(
            json.dumps([sig_tuple, skipped_tuple], separators=(",", ":")).encode("utf-8")
        ).hexdigest()[:24]
        cache_key = (sig_tuple, skipped_tuple, for_model, include_unmatched or status == "unmatched")

        with _CACHE_LOCK:
            cached = _CONTRACTS_CACHE.get(cache_key)
            if cached is not None:
                _CONTRACTS_CACHE.move_to_end(cache_key)

        if cached is None:
            meta, full_items = _compute_all_contracts(
                snapshots,
                for_model=for_model,
                include_unmatched=include_unmatched or status == "unmatched",
                skipped_count=len(skipped),
            )
            with _CACHE_LOCK:
                _CONTRACTS_CACHE[cache_key] = (meta, full_items)
                _CONTRACTS_CACHE.move_to_end(cache_key)
                while len(_CONTRACTS_CACHE) > _MAX_CACHE_ENTRIES:
                    _CONTRACTS_CACHE.popitem(last=False)
        else:
            meta, full_items = cached

    filtered = _filter_items(full_items, protocol=protocol, status=status, repo_id=repo_id, q=q)
    offset = 0
    warnings = list(meta.get("warnings") or ())
    if cursor is not None:
        cursor_sig, cursor_offset = _decode_cursor(cursor)
        if cursor_sig == sig_hash:
            offset = cursor_offset
        else:
            # Thành viên hoặc chỉ mục đã thay đổi giữa các trang: đặt lại từ đầu, không rò tên hay tổng số cũ.
            offset = 0
            warnings.append("Phạm vi thành viên hoặc chỉ mục đã thay đổi; danh sách hợp đồng đã được lọc lại.")

    page_items = filtered[offset : offset + safe_limit]
    total = len(filtered)
    has_more = (offset + len(page_items)) < total
    next_cursor = _encode_cursor(sig_hash, offset + len(page_items)) if has_more else None

    dedup_warnings = list(dict.fromkeys(warnings))
    stale_warning = " ".join(dedup_warnings) if dedup_warnings else None
    return {
        "active_project_ids": list(meta["active_project_ids"]),
        "items": page_items,
        "total": total,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "stale_warning": stale_warning,
        "warnings": dedup_warnings,
    }


def get_global_contract(
    data_dir: Path,
    registry: ProjectRegistry,
    contract_id: str,
    *,
    project_ids: list[str] | None = None,
    for_model: bool = True,
) -> dict[str, Any] | None:
    """Tra cứu 1 hợp đồng theo ID đã lưu; trả `None` ngay nếu thành viên bị gỡ hoặc nguồn bị `SourcePolicy` chặn."""
    result = list_global_contracts(
        data_dir,
        registry,
        project_ids=project_ids,
        limit=500,
        include_unmatched=True,
        for_model=for_model,
    )
    while True:
        for item in result["items"]:
            if item["id"] == contract_id:
                return item
        if not result["has_more"] or not result["next_cursor"]:
            return None
        result = list_global_contracts(
            data_dir,
            registry,
            project_ids=project_ids,
            cursor=result["next_cursor"],
            limit=500,
            include_unmatched=True,
            for_model=for_model,
        )
