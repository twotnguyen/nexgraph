"""Phân loại hunk PR, sắp xếp tour đọc diff theo mục tiêu và đồng bộ dấu đã đọc `hunk_da_doc` (`G038 G11`)."""
from __future__ import annotations

import io
import re
import sqlite3
import textwrap
import tokenize
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Literal, cast

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.prs.diff import DiffFile, DiffHunk
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

PrHunkKind = Literal["signature", "body", "format", "lockfile"]
PrReviewGoal = Literal["impact", "correctness", "security", "tests"]

VALID_HUNK_KINDS: tuple[PrHunkKind, ...] = ("signature", "body", "format", "lockfile")
VALID_REVIEW_GOALS: tuple[PrReviewGoal, ...] = ("impact", "correctness", "security", "tests")

# Cố định từ khóa nhạy cảm chỉ dùng để khớp trên đường dẫn tương đối bên trong gốc repo (`code-review-graph #1221`).
SECURITY_KEYWORDS: tuple[str, ...] = (
    "auth",
    "oauth",
    "jwt",
    "token",
    "secret",
    "secrets",
    "password",
    "passwd",
    "credential",
    "credentials",
    "crypt",
    "crypto",
    "cipher",
    "key",
    "keystore",
    "session",
    "cookie",
    "csrf",
    "xss",
    "sql",
    "acl",
    "rbac",
    "permission",
    "permissions",
    "policy",
    "security",
    "sanitize",
    "sanitizer",
    "login",
    "signup",
    "sso",
    "saml",
    "cert",
    "tls",
    "ssl",
    "webhook",
    "admin",
)
_SECURITY_KEYWORD_SET = frozenset(SECURITY_KEYWORDS)

LOCKFILE_ECOSYSTEMS: dict[str, str] = {
    "package-lock.json": "npm",
    "npm-shrinkwrap.json": "npm",
    "pnpm-lock.yaml": "pnpm",
    "yarn.lock": "yarn",
    "bun.lockb": "bun",
    "bun.lock": "bun",
    "uv.lock": "uv",
    "poetry.lock": "poetry",
    "pipfile.lock": "pipenv",
    "cargo.lock": "cargo",
    "go.sum": "go",
    "pubspec.lock": "pub",
    "gemfile.lock": "bundler",
    "composer.lock": "composer",
    "packages.lock.json": "nuget",
    "paket.lock": "paket",
    "flake.lock": "nix",
}

_GIT_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")
_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_SIGNATURE_LINE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\("),
    re.compile(r"^\s*class\s+[A-Za-z_]\w*"),
    re.compile(r"^\s*__all__\s*(?:=|\+=|\.\s*(?:append|extend|insert)\s*\()"),
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+[A-Za-z_$][\w$]*\s*\("),
    re.compile(r"^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+[A-Za-z_$][\w$]*"),
    re.compile(r"^\s*export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\([^)]*\)\s*=>"),
    re.compile(r"^\s*(?:public|private|protected|internal|static|override|virtual|abstract|async|\s)+[A-Za-z_<>[\]]+\s+[A-Za-z_]\w*\s*\("),
    re.compile(r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*"),
    re.compile(r"^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\("),
)
_DECL_HEADER_RE = re.compile(
    r"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:def|function|fn|func)\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)"
)
_METHOD_DECL_RE = re.compile(
    r"^\s*(?:(?:public|private|protected|internal|static|override|async)\s+)+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)"
)
_TS_ARROW_DECL_RE = re.compile(
    r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>"
)
_TAINT_LINE_RE = re.compile(
    r"\b(?:eval|exec|subprocess|system|popen|innerHTML|outerHTML|dangerouslySetInnerHTML|"
    r"sanitize|escape|raw|execute|query|token|secret|password|auth)\b",
    re.IGNORECASE,
)
_IMPORT_LINE_RE = re.compile(
    r"^\s*(?:from\s+([\w./-]+)\s+import|import\s+([\w.,\s-]+)|"
    r"(?:import|export)\s+[^'\"\n]*?from\s+['\"]([^'\"]+)['\"]|"
    r"require\(\s*['\"]([^'\"]+)['\"]\s*\))"
)


def _split_identifier_tokens(segment: str) -> list[str]:
    spaced = _CAMEL_BOUNDARY_RE.sub(r"\1 \2", segment)
    return [tok for tok in re.split(r"[^a-z0-9]+", spaced.lower()) if tok]


def normalize_relative_repo_path(path: str, *, repo_root: Path | None = None) -> str | None:
    """Chuẩn hóa về đường dẫn tương đối POSIX bên trong `repo_root`.

    Chặn khớp từ khóa bảo mật trên tên thư mục cha tuyệt đối (`code-review-graph #1221`).
    """
    if not isinstance(path, str):
        return None
    raw = path.strip()
    if not raw or "\x00" in raw:
        return None

    candidate = raw.replace("\\", "/")
    is_abs = candidate.startswith("/") or bool(re.match(r"^[A-Za-z]:/", candidate))
    if is_abs:
        if repo_root is None:
            return None
        try:
            rel_path = Path(raw).resolve(strict=False).relative_to(Path(repo_root).resolve(strict=False)).as_posix()
        except ValueError:
            return None
        candidate = rel_path

    while candidate.startswith("./"):
        candidate = candidate[2:]
    if not candidate or candidate.startswith("/"):
        return None
    parts = PurePosixPath(candidate).parts
    if ".." in parts:
        return None
    return candidate


def match_security_keywords(path: str, *, repo_root: Path | None = None) -> list[str]:
    """Trả danh sách `SECURITY_KEYWORDS` khớp CHỈ trên đường dẫn tương đối bên trong `repo_root` (`#1221`)."""
    rel = normalize_relative_repo_path(path, repo_root=repo_root)
    if rel is None:
        return []
    matched: list[str] = []
    seen: set[str] = set()
    for part in PurePosixPath(rel).parts:
        for tok in _split_identifier_tokens(part):
            if tok in _SECURITY_KEYWORD_SET and tok not in seen:
                seen.add(tok)
                matched.append(tok)
    return matched


def is_lockfile(file_path: str) -> bool:
    name = PurePosixPath(file_path.replace("\\", "/")).name.lower()
    return name in LOCKFILE_ECOSYSTEMS


def lockfile_ecosystem(file_path: str) -> str | None:
    name = PurePosixPath(file_path.replace("\\", "/")).name.lower()
    return LOCKFILE_ECOSYSTEMS.get(name)


def _scan_lockfile_pkg_header(line: str) -> str | None:
    stripped = line.strip()
    m_npm = re.match(r'^"(?:node_modules/)?([^"]+)":\s*\{', stripped)
    if m_npm and m_npm.group(1) not in ("packages", "dependencies"):
        return m_npm.group(1).split("node_modules/")[-1]
    m_toml = re.match(r'^name\s*=\s*"([^"]+)"', stripped)
    if m_toml:
        return m_toml.group(1)
    m_pnpm = re.match(r"^['\"]?/?(@?[^@:'\"\s]+)@([^:'\"\s]+)['\"]?:", stripped)
    if m_pnpm:
        return m_pnpm.group(1)
    m_yarn = re.match(r'^"?(@?[^@"\s:]+)@[^":\s]+.*:', stripped)
    if m_yarn:
        return m_yarn.group(1)
    m_pub = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*):\s*$", stripped)
    if m_pub and m_pub.group(1) not in ("packages", "description", "source", "dependency"):
        return m_pub.group(1)
    return None


def _scan_lockfile_version(line: str) -> str | None:
    stripped = line.strip()
    m_json = re.match(r'^"version":\s*"([^"]+)"', stripped)
    if m_json:
        return m_json.group(1)
    m_toml = re.match(r'^version\s*=\s*"([^"]+)"', stripped)
    if m_toml:
        return m_toml.group(1)
    m_yaml = re.match(r'^version\s*[:\s]\s*"?([^\s"]+)"?', stripped)
    if m_yaml:
        return m_yaml.group(1)
    return None


def _record_lockfile_line(
    ecosystem: str,
    file_path: str,
    prefix: str,
    body: str,
    current_pkg: str | None,
    old_versions: dict[str, str],
    new_versions: dict[str, str],
) -> str | None:
    if ecosystem == "go":
        m_go = re.match(r"^([^\s]+)\s+(v[^\s/]+)", body.strip())
        if m_go:
            pkg, ver = m_go.group(1), m_go.group(2)
            target = old_versions if prefix == "-" else (new_versions if prefix == "+" else None)
            if target is not None:
                target.setdefault(pkg, ver)
            return current_pkg

    if ecosystem == "pnpm":
        m_pnpm_ver = re.match(r"^['\"]?/?(@?[^@:'\"\s]+)@([^:'\"\s(]+)", body.strip())
        if m_pnpm_ver:
            pkg, ver = m_pnpm_ver.group(1), m_pnpm_ver.group(2)
            if prefix == "-":
                old_versions[pkg] = ver
            elif prefix == "+":
                new_versions[pkg] = ver
            return pkg

    pkg_hit = _scan_lockfile_pkg_header(body)
    if pkg_hit is not None:
        current_pkg = pkg_hit

    ver_hit = _scan_lockfile_version(body)
    if ver_hit is not None:
        pkg_name = current_pkg or PurePosixPath(file_path).name
        if prefix == "-":
            old_versions[pkg_name] = ver_hit
        elif prefix == "+":
            new_versions[pkg_name] = ver_hit
    return current_pkg


def extract_lockfile_package_deltas(file_path: str, hunk: DiffHunk) -> list[dict[str, Any]]:
    """Trích xuất thay đổi package/version từ hunk của tệp lockfile để vẫn kiểm tra được chi tiết khi bỏ lọc."""
    ecosystem = lockfile_ecosystem(file_path)
    if ecosystem is None:
        return []

    old_versions: dict[str, str] = {}
    new_versions: dict[str, str] = {}
    current_pkg = _scan_lockfile_pkg_header(hunk.context_label) if hunk.context_label else None

    for raw in hunk.raw_lines:
        if raw.startswith("\\"):
            continue
        prefix = raw[0] if raw else " "
        body = raw[1:] if len(raw) > 1 else ""
        current_pkg = _record_lockfile_line(
            ecosystem, file_path, prefix, body, current_pkg, old_versions, new_versions
        )

    all_pkgs = sorted(set(old_versions) | set(new_versions))
    return [
        {
            "name": pkg,
            "old_version": old_versions.get(pkg),
            "new_version": new_versions.get(pkg),
            "ecosystem": ecosystem,
        }
        for pkg in all_pkgs
    ]


def _strip_ws_outside_strings(text: str) -> str:
    """Loại bỏ khoảng trắng bên ngoài chuỗi nháy đơn/kép/backtick (bảo toàn khoảng trắng trong chuỗi & SQL)."""
    out: list[str] = []
    quote: str | None = None
    escaped = False
    for ch in text:
        if quote is not None:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            continue
        if not ch.isspace():
            out.append(ch)
    return "".join(out)


def _python_tokens_equivalent(removed: tuple[str, ...], added: tuple[str, ...]) -> bool:
    def _tokenize(lines: tuple[str, ...]) -> list[tuple[int, str]] | None:
        src = textwrap.dedent("\n".join(lines))
        try:
            toks = list(tokenize.generate_tokens(io.StringIO(src).readline))
        except (tokenize.TokenError, IndentationError):
            return None
        return [
            (t.type, t.string)
            for t in toks
            if t.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.ENCODING, tokenize.ENDMARKER)
        ]

    t_old = _tokenize(removed)
    t_new = _tokenize(added)
    if t_old is not None and t_new is not None:
        return t_old == t_new
    # Fallback khi snippet bị cắt dở ngoặc: bảo toàn thụt lề đầu dòng và kiểm tra MỌI dòng (không thoát sớm).
    if len(removed) == len(added):
        for o, n in zip(removed, added, strict=True):
            o_indent = len(o) - len(o.lstrip(" \t"))
            n_indent = len(n) - len(n.lstrip(" \t"))
            if (o.strip() or n.strip()) and o_indent != n_indent:
                return False
            if o.strip() != n.strip() and _strip_ws_outside_strings(o) != _strip_ws_outside_strings(n):
                return False
        return True
    return False


def is_format_only_hunk(hunk: DiffHunk) -> bool:
    """True nếu hunk chỉ thay đổi dòng trống, khoảng trắng ngoài chuỗi hoặc xuống dòng định dạng mà không đổi token logic."""
    removed = hunk.removed_lines
    added = hunk.added_lines
    if not removed and not added:
        return True
    if all(not line.strip() for line in removed) and all(not line.strip() for line in added):
        return True

    if hunk.file_path.endswith((".py", ".pyi")):
        return _python_tokens_equivalent(removed, added)

    old_compact = _strip_ws_outside_strings("\n".join(removed))
    new_compact = _strip_ws_outside_strings("\n".join(added))
    if old_compact == new_compact:
        return True
    # Hỗ trợ style format phổ biến (thêm/bỏ dấu `;` cuối dòng trong JS/TS/CSS).
    old_semi = re.sub(r";+$", "", "\n".join(l.strip() for l in removed), flags=re.MULTILINE)
    new_semi = re.sub(r";+$", "", "\n".join(l.strip() for l in added), flags=re.MULTILINE)
    return _strip_ws_outside_strings(old_semi) == _strip_ws_outside_strings(new_semi)


def _line_looks_like_signature(line: str) -> bool:
    return any(pat.match(line) for pat in _SIGNATURE_LINE_PATTERNS)


def classify_hunk(
    hunk: DiffHunk,
    *,
    symbol_start_lines: set[int] | None = None,
    breaking_lines: set[int] | None = None,
) -> PrHunkKind:
    """Phân loại một hunk PR thành `signature | body | format | lockfile`."""
    if is_lockfile(hunk.file_path):
        return "lockfile"
    if is_format_only_hunk(hunk):
        return "format"
    if breaking_lines:
        old_end = hunk.old_start + max(hunk.old_lines, 1) - 1
        if any(hunk.old_start <= ln <= old_end for ln in breaking_lines):
            return "signature"
    if any(_line_looks_like_signature(ln) for ln in (*hunk.removed_lines, *hunk.added_lines)):
        return "signature"
    if symbol_start_lines:
        old_end = hunk.old_start + max(hunk.old_lines, 1) - 1
        if any(hunk.old_start <= ln <= old_end for ln in symbol_start_lines):
            return "signature"
    if hunk.context_label and any(
        kw in hunk.context_label for kw in ("def ", "class ", "function ", "interface ", "fn ")
    ) and any(ln.lstrip().startswith("@") for ln in (*hunk.removed_lines, *hunk.added_lines)):
        return "signature"
    return "body"


# -------------------------------------------------------------------------------------------------
# Phân tích hợp đồng (breaking signature, removed symbol, dynamic export) từ DiffFile + GraphStore
# -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _ParsedParams:
    name: str
    is_async: bool
    required_pos: int
    max_pos: int | None
    param_names: tuple[str, ...]
    has_varargs: bool


def _split_top_level(inner: str) -> list[str]:
    out: list[str] = []
    depth = 0
    quote: str | None = None
    escaped = False
    buf: list[str] = []
    for ch in inner:
        if quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
            continue
        if ch in "([{<":
            depth += 1
        elif ch in ")]}>":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            part = "".join(buf).strip()
            if part:
                out.append(part)
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def _parse_decl_line(line: str) -> _ParsedParams | None:
    for pat in (_DECL_HEADER_RE, _TS_ARROW_DECL_RE, _METHOD_DECL_RE):
        m = pat.match(line)
        if m:
            name, inner = m.group(1), m.group(2).strip()
            is_async = bool(re.search(r"\basync\b", line[: m.start(1)]))
            if not inner:
                return _ParsedParams(name=name, is_async=is_async, required_pos=0, max_pos=0, param_names=(), has_varargs=False)
            parts = _split_top_level(inner)
            req = 0
            total = 0
            has_var = False
            names: list[str] = []
            for idx, raw in enumerate(parts):
                p = raw.strip()
                if not p or p in ("/", "*"):
                    continue
                if idx == 0 and p in ("self", "cls", "this"):
                    continue
                if p.startswith(("**", "*", "...")):
                    has_var = True
                    continue
                has_default = "=" in p and "=>" not in p.split("=", 1)[0]
                lhs = p.split("=", 1)[0].split(":", 1)[0].strip()
                is_opt = has_default or lhs.endswith("?")
                clean_name = lhs.rstrip("?").strip()
                if clean_name:
                    names.append(clean_name)
                if not is_opt:
                    req += 1
                total += 1
            return _ParsedParams(
                name=name,
                is_async=is_async,
                required_pos=req,
                max_pos=None if has_var else total,
                param_names=tuple(names),
                has_varargs=has_var,
            )
    return None


def _callers_for_symbol(
    conn: sqlite3.Connection,
    file_path: str,
    symbol_label: str,
    *,
    allows: Any = lambda _: True,
) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT ns.id_nut, ns.nhan, ts.duong_dan_tuong_doi, c.dong_bang_chung,"
        " nd.id_nut, nd.nhan, nd.dong_bat_dau"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh = 'CALLS'"
        " AND td.duong_dan_tuong_doi = ? AND nd.nhan = ?"
        " ORDER BY ts.duong_dan_tuong_doi, c.dong_bang_chung, ns.id_nut",
        (file_path, symbol_label),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        caller_file = str(r[2])
        if not allows(caller_file):
            continue
        out.append({
            "symbol_id": str(r[4]),
            "symbol_label": str(r[5]),
            "file": file_path,
            "line": r[6],
            "caller_id": str(r[0]),
            "caller_label": str(r[1]),
            "caller_file": caller_file,
            "caller_line": r[3],
            "snapshot_side": "base",
            "caller_still_exists": True,
            "target_removed": False,
        })
    return out


def analyze_pr_contracts(
    store: GraphStore,
    files: list[DiffFile],
    *,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Phân tích gãy chữ ký/xóa symbol còn caller và cấu trúc động (fail-closed) từ unified diff + đồ thị gốc."""
    allows = source.allows if source is not None else (lambda _: True)
    signature_diff: list[dict[str, Any]] = []
    breaking_lines_by_file: dict[str, set[int]] = {}
    uncertain_contracts: list[dict[str, Any]] = []
    fail_closed = False

    # Kiểm tra các caller đã tự sửa lời gọi trong cùng PR để tránh báo nhầm.
    added_call_lines_by_file = {
        f.path: "\n".join(f.added)
        for f in files
        if allows(f.path)
    }

    for f in files:
        if not allows(f.path) or (f.old_path is not None and not allows(f.old_path)):
            continue
        lookup_path = f.old_path or f.path

        # Phát hiện xuất khẩu động / spread động (`code-graph-rag #4063`)
        for ln in f.added:
            if "__all__.append" in ln or "__all__.extend" in ln or "__all__ +=" in ln or "eval(" in ln or "exec(" in ln:
                fail_closed = True
                uncertain_contracts.append({
                    "file": f.path,
                    "line": None,
                    "symbol": "__all__" if "__all__" in ln else "dynamic",
                    "kind": "dynamic_export_unknown",
                    "fail_closed": True,
                    "detail": "Xuất khẩu hoặc thực thi động không xác định tĩnh được hợp đồng (fail-closed).",
                })

        old_decls: dict[str, tuple[int | None, _ParsedParams, str]] = {}
        new_decls: dict[str, tuple[_ParsedParams, str]] = {}

        if f.removed:
            for ln_no, line_txt in sorted(f.removed.items()):
                parsed = _parse_decl_line(line_txt)
                if parsed is not None:
                    old_decls[parsed.name] = (ln_no, parsed, line_txt.strip())
        for line_txt in f.added:
            parsed = _parse_decl_line(line_txt)
            if parsed is not None:
                new_decls[parsed.name] = (parsed, line_txt.strip())

        for sym_name, (old_line, old_p, old_sig) in sorted(old_decls.items()):
            callers = _callers_for_symbol(store.conn, lookup_path, sym_name, allows=allows)
            if sym_name not in new_decls:
                if f.status == "D" or callers:
                    breaking_lines_by_file.setdefault(f.path, set()).add(old_line or 1)
                    marked_callers = [{**c, "target_removed": True} for c in callers]
                    signature_diff.append({
                        "node_id": callers[0]["symbol_id"] if callers else f"{lookup_path}::{sym_name}",
                        "label": sym_name,
                        "file": f.path,
                        "line_start": old_line,
                        "old_signature": old_sig,
                        "new_signature": None,
                        "breaking_kind": "removed" if callers else None,
                        "fail_closed": False,
                        "affected_callers": marked_callers,
                    })
                continue

            new_p, new_sig = new_decls[sym_name]
            breaking_kind: str | None = None
            is_fc = False
            if new_p.has_varargs and not old_p.has_varargs:
                breaking_kind = "spread_unknown"
                is_fc = True
                fail_closed = True
            elif old_p.is_async != new_p.is_async:
                breaking_kind = "async_changed"
            elif new_p.required_pos > old_p.required_pos or (
                new_p.max_pos is not None and old_p.max_pos is not None and new_p.max_pos < old_p.max_pos
            ):
                breaking_kind = "arity_required_added"
            elif old_p.param_names[: old_p.required_pos] != new_p.param_names[: old_p.required_pos]:
                breaking_kind = "keyword_changed"

            # Lọc các caller đã được cập nhật ngay trong cùng PR
            unresolved_callers: list[dict[str, Any]] = []
            for c in callers:
                cfile = c["caller_file"]
                if cfile in added_call_lines_by_file and sym_name in added_call_lines_by_file[cfile]:
                    continue
                unresolved_callers.append(c)

            if breaking_kind is not None:
                breaking_lines_by_file.setdefault(f.path, set()).add(old_line or 1)
                signature_diff.append({
                    "node_id": callers[0]["symbol_id"] if callers else f"{lookup_path}::{sym_name}",
                    "label": sym_name,
                    "file": f.path,
                    "line_start": old_line,
                    "old_signature": old_sig,
                    "new_signature": new_sig,
                    "breaking_kind": breaking_kind,
                    "fail_closed": is_fc,
                    "affected_callers": unresolved_callers,
                })

    breaking_count = sum(
        1
        for item in signature_diff
        if item.get("breaking_kind") in ("arity_required_added", "keyword_changed", "async_changed", "removed")
        and not item.get("fail_closed")
    )
    return {
        "signature_diff": signature_diff,
        "breaking_count": breaking_count,
        "breaking_lines_by_file": breaking_lines_by_file,
        "uncertain_contracts": uncertain_contracts,
        "fail_closed": fail_closed,
    }


def detect_reversed_edge_files(
    store: GraphStore,
    files: list[DiffFile],
    *,
    source: SourcePolicy | None = None,
) -> set[str]:
    """Phát hiện tệp có dòng import/phụ thuộc mới đảo chiều cạnh sẵn có trong đồ thị nhánh gốc."""
    allows = source.allows if source is not None else (lambda _: True)
    reversed_files: set[str] = set()
    for f in files:
        if not allows(f.path) or f.status == "D" or not f.added:
            continue
        # Lấy các tệp hiện đang được `f.path` cung cấp (tức B -> f.path trong base graph).
        rows = store.conn.execute(
            "SELECT DISTINCT ts.duong_dan_tuong_doi FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE td.duong_dan_tuong_doi = ? AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
            " AND c.loai_canh IN ('IMPORTS', 'CALLS')",
            (f.path,),
        ).fetchall()
        incoming_files = [str(r[0]) for r in rows if allows(str(r[0]))]
        if not incoming_files:
            continue
        incoming_stems = {PurePosixPath(p).stem: p for p in incoming_files}
        for line in f.added:
            m = _IMPORT_LINE_RE.match(line)
            if not m:
                continue
            mod_raw = next((g for g in m.groups() if g), "")
            for part in re.split(r"[,\s]+", mod_raw):
                stem = part.strip().rsplit(".", 1)[-1].rsplit("/", 1)[-1]
                if stem and stem in incoming_stems:
                    reversed_files.add(f.path)
                    break
    return reversed_files


# -------------------------------------------------------------------------------------------------
# Kết nối `hunk_da_doc` (`AppPrefsStore`) và xây dựng tour đọc diff (`build_diff_tour`)
# -------------------------------------------------------------------------------------------------


def _is_valid_storage_sha(value: object) -> bool:
    return isinstance(value, str) and bool(_GIT_SHA_RE.fullmatch(value))


def _is_valid_uuid_project_id(value: object) -> bool:
    return isinstance(value, str) and len(value) == 36 and not any(ch.isspace() for ch in value)


def load_read_hunk_map(
    app_conn: sqlite3.Connection | None,
    *,
    project_id: str | None,
    repo_key: str,
    base_sha: str,
    head_sha: str,
) -> dict[tuple[str, str], int]:
    """Đọc map `(file_path, hunk_digest) -> read_at` từ `app.db.hunk_da_doc`."""
    if (
        app_conn is None
        or not _is_valid_uuid_project_id(project_id)
        or not repo_key.strip()
        or not _is_valid_storage_sha(base_sha)
        or not _is_valid_storage_sha(head_sha)
    ):
        return {}
    assert project_id is not None
    rows = AppPrefsStore(app_conn).list_read_pr_hunks(
        project_id,
        repo_key=repo_key,
        base_sha=base_sha,
        head_sha=head_sha,
    )
    return {(r["file_path"], r["hunk_digest"]): int(r["read_at"]) for r in rows}


def mark_pr_hunk_read_state(
    app_conn: sqlite3.Connection,
    *,
    project_id: str,
    repo_key: str,
    base_sha: str,
    head_sha: str,
    file_path: str,
    hunk_digest: str,
    read: bool = True,
) -> dict[str, Any]:
    """Đánh dấu hoặc bỏ đánh dấu một hunk PR đã đọc trong `app.db.hunk_da_doc`."""
    prefs = AppPrefsStore(app_conn)
    if read:
        rec = prefs.mark_pr_hunk_read(project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)
        return {**rec, "read": True}
    removed = prefs.unmark_pr_hunk_read(project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)
    return {
        "project_id": project_id,
        "repo_key": repo_key,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "file_path": file_path,
        "hunk_digest": hunk_digest,
        "read": False,
        "read_at": None,
        "removed": removed,
    }


def clear_pr_read_hunks(
    app_conn: sqlite3.Connection,
    *,
    project_id: str,
    repo_key: str | None = None,
    base_sha: str | None = None,
    head_sha: str | None = None,
) -> int:
    """Xóa các dấu hunk đã đọc theo phạm vi dự án/repo/cặp SHA."""
    return AppPrefsStore(app_conn).clear_read_pr_hunks(
        project_id,
        repo_key=repo_key,
        base_sha=base_sha,
        head_sha=head_sha,
    )


def _symbol_start_lines_by_file(conn: sqlite3.Connection, paths: Iterable[str]) -> dict[str, set[int]]:
    clean = sorted({p for p in paths if p})
    if not clean:
        return {}
    marks = ",".join("?" * len(clean))
    out: dict[str, set[int]] = {}
    rows = conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.dong_bat_dau"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        f" WHERE t.duong_dan_tuong_doi IN ({marks})"
        " AND n.loai_nut IN ('function', 'method', 'class')"
        " AND n.dong_bat_dau IS NOT NULL",
        clean,
    ).fetchall()
    for r in rows:
        out.setdefault(str(r[0]), set()).add(int(r[1]))
    return out


def _priority_for_hunk(
    *,
    kind: PrHunkKind,
    goal: PrReviewGoal | None,
    is_breaking: bool,
    is_security: bool,
    is_taint: bool,
    is_reversed: bool,
    has_rule: bool,
    is_test: bool,
    goal_relevance: list[PrReviewGoal],
) -> tuple[float, str]:
    base_scores: dict[PrHunkKind, float] = {
        "signature": 80.0,
        "body": 50.0,
        "lockfile": 15.0,
        "format": 5.0,
    }
    score = base_scores[kind]
    reasons: list[str] = []

    if kind == "signature":
        reasons.append("Thay đổi chữ ký/giao diện công khai")
    elif kind == "body":
        reasons.append("Thay đổi logic thân hàm")
    elif kind == "lockfile":
        reasons.append("Thay đổi phụ thuộc trong lockfile")
    else:
        reasons.append("Chỉ thay đổi định dạng/khoảng trắng")

    if is_breaking:
        score += 35.0
        reasons.append("làm gãy hợp đồng gọi hiện có")
    if is_reversed:
        score += 20.0
        reasons.append("đảo chiều phụ thuộc")
    if is_security or is_taint:
        score += 25.0
        reasons.append("chạm vùng nhạy cảm/dòng dữ liệu")
    if has_rule:
        score += 18.0
        reasons.append("vi phạm luật AST/kiến trúc")
    if is_test:
        score += 8.0
        reasons.append("cập nhật kiểm thử")

    if goal is not None:
        if (goal == "impact" and (kind == "signature" or is_breaking or is_reversed)) or (
            goal == "correctness" and (kind in ("signature", "body") or is_breaking or has_rule)
        ):
            score += 25.0
        elif goal == "security" and (is_security or is_taint or has_rule or kind == "lockfile"):
            score += 30.0
        elif goal == "tests" and is_test:
            score += 35.0
        elif goal not in goal_relevance and kind in ("format", "lockfile"):
            score -= 5.0

    return round(score, 2), "; ".join(reasons)


def build_diff_tour(
    store: GraphStore,
    root: Path,
    files: list[DiffFile],
    *,
    repo_key: str,
    base_sha: str,
    head_sha: str,
    pr_number: int | None = None,
    goal: PrReviewGoal | str | None = None,
    include_hidden: bool = False,
    source: SourcePolicy | None = None,
    app_conn: sqlite3.Connection | None = None,
    project_id: str | None = None,
    rule_findings: list[dict[str, Any]] | None = None,
    contract_report: dict[str, Any] | None = None,
    test_paths: list[str] | None = None,
) -> dict[str, Any]:
    """Xây dựng tour đọc diff ưu tiên từ danh sách `DiffFile`, gắn SHA + `hunk_digest` và trạng thái đã đọc."""
    norm_goal: PrReviewGoal | None = None
    if goal is not None:
        g_clean = str(goal).strip().lower()
        if g_clean not in VALID_REVIEW_GOALS:
            raise ValueError(f"Mục tiêu đọc diff không hợp lệ: {goal!r}; chọn trong {', '.join(VALID_REVIEW_GOALS)}")
        norm_goal = cast(PrReviewGoal, g_clean)

    allows = source.allows if source is not None else (lambda _: True)
    safe_files = [
        f for f in files
        if allows(f.path) and (f.old_path is None or allows(f.old_path))
    ]
    safe_test_paths = sorted({p for p in (test_paths or []) if allows(p)})

    contracts = contract_report or analyze_pr_contracts(store, safe_files, source=source)
    breaking_lines_by_file: dict[str, set[int]] = contracts.get("breaking_lines_by_file") or {}
    reversed_files = detect_reversed_edge_files(store, safe_files, source=source)
    sym_starts = _symbol_start_lines_by_file(store.conn, [f.old_path or f.path for f in safe_files])

    rules_by_file: dict[str, list[dict[str, Any]]] = {}
    for rf in rule_findings or []:
        rf_file = str(rf.get("file") or "")
        if rf_file and allows(rf_file):
            rules_by_file.setdefault(rf_file, []).append(rf)

    read_map = load_read_hunk_map(
        app_conn,
        project_id=project_id,
        repo_key=repo_key,
        base_sha=base_sha,
        head_sha=head_sha,
    )

    built_hunks: list[dict[str, Any]] = []
    hidden_counts = {"format": 0, "lockfile": 0}

    for f in safe_files:
        rel = f.path
        sec_hits = match_security_keywords(rel, repo_root=root)
        is_sec_path = bool(sec_hits)
        is_test_file = is_test_path(rel)
        is_rev = rel in reversed_files
        file_sym_starts = sym_starts.get(f.old_path or rel, set())
        file_breaking = breaking_lines_by_file.get(rel, set())
        file_rules = rules_by_file.get(rel, [])

        for hunk in f.hunks:
            kind = classify_hunk(
                hunk,
                symbol_start_lines=file_sym_starts,
                breaking_lines=file_breaking,
            )
            old_end = hunk.old_start + max(hunk.old_lines, 1) - 1
            hunk_breaking = any(hunk.old_start <= ln <= old_end for ln in file_breaking)
            hunk_taint = is_sec_path or any(
                _TAINT_LINE_RE.search(ln) for ln in (*hunk.added_lines, *hunk.removed_lines)
            )
            hunk_rule_ids = sorted({
                str(r["rule_id"])
                for r in file_rules
                if r.get("line") is None or (hunk.new_start <= int(r["line"]) <= hunk.new_start + max(hunk.new_lines, 1))
            })

            relevance: list[PrReviewGoal] = []
            if kind == "signature" or hunk_breaking or is_rev:
                relevance.append("impact")
            if kind in ("signature", "body") or hunk_rule_ids or hunk_breaking:
                relevance.append("correctness")
            if is_sec_path or hunk_taint or hunk_rule_ids or kind == "lockfile":
                relevance.append("security")
            if is_test_file or (kind in ("signature", "body") and safe_test_paths):
                relevance.append("tests")

            hidden_default = kind in ("format", "lockfile")
            if kind == "format":
                hidden_counts["format"] += 1
            elif kind == "lockfile":
                hidden_counts["lockfile"] += 1

            score, reason = _priority_for_hunk(
                kind=kind,
                goal=norm_goal,
                is_breaking=hunk_breaking,
                is_security=is_sec_path,
                is_taint=hunk_taint,
                is_reversed=is_rev,
                has_rule=bool(hunk_rule_ids),
                is_test=is_test_file,
                goal_relevance=relevance,
            )

            lock_deltas = extract_lockfile_package_deltas(rel, hunk) if kind == "lockfile" else []
            read_at = read_map.get((rel, hunk.hunk_digest))
            hunk_dict: dict[str, Any] = {
                "hunk_id": f"{rel}#{hunk.hunk_index}:{hunk.hunk_digest[:12]}",
                "file_path": rel,
                "old_path": f.old_path,
                "kind": kind,
                "goal_relevance": relevance,
                "order": 0,
                "priority_score": score,
                "reason": reason,
                "old_start": hunk.old_start,
                "old_lines": hunk.old_lines,
                "new_start": hunk.new_start,
                "new_lines": hunk.new_lines,
                "header": hunk.header,
                "diff_text": "\n".join([hunk.header, *hunk.raw_lines]),
                "hunk_digest": hunk.hunk_digest,
                "read": read_at is not None,
                "read_at": read_at,
                "base_sha": base_sha,
                "head_sha": head_sha,
                "hidden_by_default": hidden_default,
                "reversed_edge": is_rev,
                "taint_related": hunk_taint,
                "arch_rule_ids": hunk_rule_ids,
                "test_paths": safe_test_paths if kind in ("signature", "body") else ([] if is_test_file else []),
            }
            if lock_deltas:
                hunk_dict["lockfile_package_deltas"] = lock_deltas
            built_hunks.append(hunk_dict)

    # Sắp xếp tất định theo ưu tiên giảm dần, giữ thứ tự file/hunk khi bằng điểm.
    kind_rank = {"signature": 0, "body": 1, "lockfile": 2, "format": 3}
    built_hunks.sort(
        key=lambda h: (
            -float(h["priority_score"]),
            kind_rank.get(str(h["kind"]), 9),
            str(h["file_path"]),
            int(h["old_start"]),
            str(h["hunk_digest"]),
        )
    )
    for idx, item in enumerate(built_hunks, start=1):
        item["order"] = idx

    if include_hidden:
        visible_hunks = built_hunks
        hidden_hunks: list[dict[str, Any]] = []
    else:
        visible_hunks = [h for h in built_hunks if not h["hidden_by_default"]]
        hidden_hunks = [h for h in built_hunks if h["hidden_by_default"]]
        for idx, item in enumerate(visible_hunks, start=1):
            item["order"] = idx

    read_count = sum(1 for h in built_hunks if h["read"])
    out: dict[str, Any] = {
        "pr_number": pr_number,
        "repo_key": repo_key,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "goal": norm_goal,
        "include_hidden": include_hidden,
        "hunks": visible_hunks,
        "hidden_counts": hidden_counts,
        "read_count": read_count,
        "total_count": len(built_hunks),
    }
    if not include_hidden and hidden_hunks:
        out["hidden_hunks"] = hidden_hunks
    return out
