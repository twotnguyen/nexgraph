"""Phát hiện sai lệch giữa tài liệu / sơ đồ / cấu hình YAML-JSON với mã nguồn hai phía (G037 G09).

Quy tắc bảo mật & độ chính xác:
- Bỏ qua `# Heading`, liên kết và mã nhúng nằm bên trong HTML comment `<!-- ... -->`
  hoặc fenced code block (`graphify #6167`) khi bóc đề mục/liên kết Markdown.
- YAML/JSON chỉ trích xuất đường khóa (`key_path`) và gắn `values_redacted=True`;
  TUYỆT ĐỐI không đưa giá trị cấu hình hay bí mật vào báo cáo.
- Phân biệt rõ 5 trạng thái: `missing_target`, `renamed`, `unindexed`, `conflict`, `ok`.
- Tôn trọng `SourcePolicy` và chống path traversal / symlink thoát gốc dự án.
"""
from __future__ import annotations

import hashlib
import json
import os
import posixpath
import re
import sqlite3
import subprocess
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

from nexgraph_engine.analysis.arch.diagram_diff import diff_diagram_with_graph
from nexgraph_engine.analysis.changes.structural_delta import (
    _parse_contract_signature,
    git_ls_tree_files,
    is_safe_git_ref,
    resolve_git_sha,
)
from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, safe_project_path
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import SKIP_DIRS, is_test_path
from nexgraph_engine.indexing.index.spans import bytes_spans
from nexgraph_engine.storage.store.graph_store import GraphStore

_DOC_EXTS = frozenset({".md", ".markdown"})
_CFG_EXTS = frozenset({".yaml", ".yml", ".json"})
# Không coi biểu tượng `.svg` giao diện là sơ đồ kiến trúc.
_DIAGRAM_EXTS = frozenset({".mmd", ".drawio", ".excalidraw"})
_CODE_EXTS = frozenset({".py", ".pyi", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".cs", ".dart"})
_IGNORED_CFG_NAMES = frozenset({
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "tsconfig.json",
    "jsconfig.json", "secret.yaml", "secret.yml", "secrets.yaml", "secrets.yml",
})
_NON_CODE_DOC_EXTS = frozenset({
    ".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".org",
    ".yaml", ".yml", ".json", ".jsonc", ".toml", ".ini", ".cfg", ".conf",
    ".html", ".htm", ".css", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf",
    ".example", ".sample", ".template", ".lock", ".csv", ".tsv",
})
_MINIFIED_SUFFIXES = (".min.js", ".min.mjs", ".min.cjs", ".min.css", ".bundle.js", ".chunk.js")
_FIXTURE_OR_EVAL_RE = re.compile(
    r"(?:^|/)(?:__fixtures__|fixtures|testdata|__snapshots__|snapshots|evals?|conformance|goldens?)/",
    re.IGNORECASE,
)
_HELM_TEMPLATE_PATH_RE = re.compile(
    r"(?:^|/)(?:(?:charts|helm)/.*/)?templates/[^/]+\.ya?ml$",
    re.IGNORECASE,
)
_HELM_GO_TEMPLATE_RE = re.compile(
    r"\{\{-?\s*(?:\.|if\b|range\b|with\b|include\b|define\b|template\b|end\b|else\b|tpl\b)"
)
_JSONC_TRAILING_COMMA_RE = re.compile(r",(\s*[}\]])")
_ROUTE_PARAM_RE = re.compile(r"(?:\{[^/}]+\}|:[A-Za-z_][A-Za-z0-9_]*|<[^>]+>)")
_STORED_ROUTE_LABEL_RE = re.compile(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(/\S*)$", re.IGNORECASE)
_MAX_SCAN_FILES = 300
_MAX_CODE_SCAN_FILES = 600

_FENCE_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})(.*)$")
_HEADING_RE = re.compile(r"^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$")
_MD_LINK_RE = re.compile(r"(?<!!)\[([^\]]+)\]\(([^)]+)\)")
_INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
_ROUTE_BACKTICK_RE = re.compile(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(/[^\s`]*)$", re.IGNORECASE)
_FILE_SYM_RE = re.compile(r"^([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?:::|#)([A-Za-z_][A-Za-z0-9_.]*)$")
_CALL_BACKTICK_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.]*)\(([^()]*)\)$")
_FILE_PATH_RE = re.compile(r"^([A-Za-z0-9_./-]+\.(?:py|pyi|ts|tsx|js|jsx|dart|go|rs|java|cs|md|ya?ml|json))$")
_BARE_IDENT_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]{1,120})$")
_ROUTE_DECORATOR_RE = re.compile(
    r"""@\s*(?:app|router|bp|api)\.(get|post|put|patch|delete|options|head)\(\s*['"]([^'"]+)['"]""",
    re.IGNORECASE,
)
_NEST_ROUTE_RE = re.compile(
    r"""@(Get|Post|Put|Patch|Delete|Options|Head)\(\s*(?:['"]([^'"]*)['"])?\s*\)""",
)


@dataclass(frozen=True)
class _ParsedDoc:
    headings: dict[str, int]  # slug -> 1-based line
    links: list[tuple[int, str, str]]  # (line, label, target)
    code_refs: list[tuple[int, str]]  # (line, raw_token)
    mermaid_blocks: list[tuple[int, str]]  # (start_line, mermaid_text)


def _norm_rel(path: str) -> str:
    cleaned = (path or "").strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("/") or "\0" in cleaned or ".." in cleaned.split("/"):
        raise ValueError(f"Đường dẫn không hợp lệ: {path!r}")
    return cleaned


def _slugify_heading(title: str) -> str:
    clean = re.sub(r"`([^`]+)`", r"\1", title.strip())
    clean = clean.lower()
    clean = re.sub(r"[^\w\s-]", "", clean, flags=re.UNICODE)
    clean = re.sub(r"\s+", "-", clean.strip())
    return clean.strip("-")


def _strip_html_comments_in_line(
    line: str,
    in_comment: bool,
) -> tuple[str, bool]:
    """Thay nội dung nằm trong `<!-- ... -->` bằng khoảng trắng để giữ nguyên số dòng."""
    out: list[str] = []
    pos = 0
    n = len(line)
    cur_comment = in_comment
    while pos < n:
        if cur_comment:
            end_idx = line.find("-->", pos)
            if end_idx == -1:
                out.append(" " * (n - pos))
                return "".join(out), True
            out.append(" " * (end_idx + 3 - pos))
            pos = end_idx + 3
            cur_comment = False
        else:
            start_idx = line.find("<!--", pos)
            if start_idx == -1:
                out.append(line[pos:])
                return "".join(out), False
            out.append(line[pos:start_idx])
            pos = start_idx
            cur_comment = True
    return "".join(out), cur_comment


def parse_markdown_safely(text: str) -> _ParsedDoc:
    """Bóc đề mục, liên kết và tham chiếu từ Markdown, bỏ qua HTML comment `<!-- ... -->` và fenced code."""
    headings: dict[str, int] = {}
    links: list[tuple[int, str, str]] = []
    code_refs: list[tuple[int, str]] = []
    mermaid_blocks: list[tuple[int, str]] = []

    fence_char: str | None = None
    fence_len = 0
    fence_lang = ""
    fence_start_line = 0
    fence_buf: list[str] = []
    in_comment = False
    heading_counts: dict[str, int] = {}

    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        if fence_char is not None:
            m_end = _FENCE_RE.match(raw_line)
            if m_end and m_end.group(1)[0] == fence_char and len(m_end.group(1)) >= fence_len and not m_end.group(2).strip():
                if fence_lang == "mermaid" and fence_buf:
                    mermaid_blocks.append((fence_start_line, "\n".join(fence_buf)))
                fence_char = None
                fence_len = 0
                fence_lang = ""
                fence_buf = []
            elif fence_lang == "mermaid":
                fence_buf.append(raw_line)
            continue

        stripped_line, in_comment = _strip_html_comments_in_line(raw_line, in_comment)
        m_fence = _FENCE_RE.match(stripped_line)
        if m_fence:
            marker = m_fence.group(1)
            fence_char = marker[0]
            fence_len = len(marker)
            fence_lang = m_fence.group(2).strip().split(" ", 1)[0].lower()
            fence_start_line = line_no
            fence_buf = []
            continue

        if not stripped_line.strip():
            continue

        m_head = _HEADING_RE.match(stripped_line)
        if m_head:
            base_slug = _slugify_heading(m_head.group(2))
            if base_slug:
                cnt = heading_counts.get(base_slug, 0)
                heading_counts[base_slug] = cnt + 1
                slug = base_slug if cnt == 0 else f"{base_slug}-{cnt}"
                headings[slug] = line_no

        for m_link in _MD_LINK_RE.finditer(stripped_line):
            raw_target = m_link.group(2).strip()
            if raw_target.startswith("<") and ">" in raw_target:
                raw_target = raw_target[1 : raw_target.index(">")].strip()
            else:
                raw_target = raw_target.split(" ", 1)[0].strip()
            if raw_target:
                links.append((line_no, m_link.group(1).strip(), raw_target))

        outside_links = _MD_LINK_RE.sub(" ", stripped_line)
        for m_code in _INLINE_CODE_RE.finditer(outside_links):
            tok = m_code.group(1).strip()
            if tok:
                code_refs.append((line_no, tok))

    return _ParsedDoc(headings=headings, links=links, code_refs=code_refs, mermaid_blocks=mermaid_blocks)


def _value_type_tag(val: Any) -> str:
    if val is None:
        return "null"
    if isinstance(val, bool):
        return "boolean"
    if isinstance(val, (int, float)):
        return "number"
    if isinstance(val, str):
        return "string"
    if isinstance(val, list):
        return "array"
    if isinstance(val, dict):
        return "object"
    return "unknown"


def _flatten_key_paths(data: Any, prefix: str = "") -> dict[str, str]:
    """Chỉ trích đường khóa (`key_path`) và nhãn kiểu chung (`object`/`array`/`string`...); KHÔNG giữ giá trị."""
    out: dict[str, str] = {}
    if isinstance(data, dict):
        if prefix:
            out[prefix] = "object"
        for k, v in data.items():
            key_str = str(k)
            child_path = f"{prefix}.{key_str}" if prefix else key_str
            if isinstance(v, dict):
                out.update(_flatten_key_paths(v, child_path))
            elif isinstance(v, list):
                out[child_path] = "array"
                for elem in v:
                    if isinstance(elem, dict):
                        out.update(_flatten_key_paths(elem, f"{child_path}[]"))
            else:
                out[child_path] = _value_type_tag(v)
    elif isinstance(data, list) and prefix:
        out[prefix] = "array"
    return out


class _TagTolerantSafeLoader(yaml.SafeLoader):
    """YAML SafeLoader bỏ qua custom tag (vd `!ENV`, `tag:yaml.org,...` trong `mkdocs.yml`) nhưng vẫn báo lỗi cú pháp."""


_TagTolerantSafeLoader.add_multi_constructor("", lambda loader, suffix, node: None)


def _strip_jsonc(content: str) -> str:
    """Loại chú thích `//`, `/* ... */` và dấu phẩy thừa cho tệp JSONC/tsconfig."""
    out: list[str] = []
    i = 0
    n = len(content)
    in_str = False
    while i < n:
        ch = content[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(content[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and content[i + 1] == "/":
            i += 2
            while i < n and content[i] != "\n":
                i += 1
        elif ch == "/" and i + 1 < n and content[i + 1] == "*":
            end = content.find("*/", i + 2)
            if end == -1:
                break
            i = end + 2
        else:
            out.append(ch)
            i += 1
    return _JSONC_TRAILING_COMMA_RE.sub(r"\1", "".join(out))


def _is_helm_or_secret_cfg(rel_path: str, content: str) -> bool:
    name_low = PurePosixPath(rel_path).name.lower()
    if name_low in _IGNORED_CFG_NAMES or (name_low.startswith(("tsconfig.", "jsconfig.")) and name_low.endswith(".json")):
        return True
    ext = Path(rel_path).suffix.lower()
    return bool(
        ext in (".yaml", ".yml")
        and (_HELM_TEMPLATE_PATH_RE.search(rel_path) or _HELM_GO_TEMPLATE_RE.search(content))
    )


def _is_skipped_drift_path(rel_path: str) -> bool:
    low = rel_path.lower()
    if low.endswith(_MINIFIED_SUFFIXES):
        return True
    if _FIXTURE_OR_EVAL_RE.search(rel_path):
        return True
    ext = Path(rel_path).suffix.lower()
    if ext in _CFG_EXTS:
        name_low = PurePosixPath(rel_path).name.lower()
        if name_low in _IGNORED_CFG_NAMES or _HELM_TEMPLATE_PATH_RE.search(rel_path):
            return True
    return bool(ext in _CODE_EXTS and is_test_path(rel_path))


def parse_config_key_paths(rel_path: str, content: str) -> dict[str, str] | None:
    """Phân tích tĩnh YAML/JSON trả `{key_path: type_tag}` (0 giá trị cấu hình/bí mật)."""
    ext = Path(rel_path).suffix.lower()
    if _is_helm_or_secret_cfg(rel_path, content):
        return {}
    try:
        if ext == ".json":
            try:
                parsed = json.loads(content)
            except json.JSONDecodeError:
                parsed = json.loads(_strip_jsonc(content))
            if not isinstance(parsed, dict):
                return {}
            return _flatten_key_paths(parsed)
        if ext in (".yaml", ".yml"):
            merged: dict[str, str] = {}
            docs = list(yaml.load_all(content, Loader=_TagTolerantSafeLoader))
            for doc in docs:
                if isinstance(doc, dict):
                    merged.update(_flatten_key_paths(doc))
            return merged
        return None
    except (json.JSONDecodeError, yaml.YAMLError):
        return None


def _git_show_text(root: Path, ref: str, rel_path: str) -> str | None:
    if not is_safe_git_ref(ref) or "\0" in rel_path:
        return None
    try:
        out = run_captured(
            safe_git_cmd("show", "--no-textconv", "--end-of-options", f"{ref}:{rel_path}"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.decode("utf-8", "replace")


def _git_show_texts_batch(root: Path, ref: str, rel_paths: list[str]) -> dict[str, str]:
    """Đọc hàng loạt blob tại `ref` bằng duy nhất 1 tiến trình `git cat-file --batch` (tránh spawn N lần trên Windows)."""
    if not rel_paths or not is_safe_git_ref(ref):
        return {}
    out_map: dict[str, str] = {}
    batch_paths: list[str] = []
    for p in rel_paths:
        if "\0" in p:
            continue
        if "\n" in p or "\r" in p:
            txt = _git_show_text(root, ref, p)
            if txt is not None:
                out_map[p] = txt
        else:
            batch_paths.append(p)
    if not batch_paths:
        return out_map
    payload = "".join(f"{ref}:{p}\n" for p in batch_paths).encode("utf-8")
    try:
        res = run_captured(
            safe_git_cmd("cat-file", "--batch"),
            cwd=root,
            env=safe_git_env(),
            timeout=30,
            input_bytes=payload,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return out_map
    if res.returncode != 0:
        return out_map
    raw = res.stdout
    pos = 0
    total = len(raw)
    for p in batch_paths:
        nl = raw.find(b"\n", pos)
        if nl == -1:
            break
        header = raw[pos:nl].decode("utf-8", "replace")
        pos = nl + 1
        if header.endswith(" missing") or header.endswith(" ambiguous"):
            continue
        parts = header.rsplit(" ", 2)
        if len(parts) != 3:
            break
        _oid, obj_type, size_str = parts
        try:
            size = int(size_str)
        except ValueError:
            break
        if size < 0 or pos + size > total:
            break
        if obj_type == "blob" and size <= MAX_MODEL_SOURCE_BYTES:
            out_map[p] = raw[pos : pos + size].decode("utf-8", "replace")
        pos += size
        if pos < total and raw[pos : pos + 1] == b"\n":
            pos += 1
    return out_map


def _git_renames(root: Path, base_sha: str, head_sha: str | None) -> dict[str, str]:
    cmd = ["diff", "--name-status", "-z", "-M", "--relative", base_sha]
    if head_sha is not None:
        cmd.append(head_sha)
    cmd.append("--")
    try:
        out = run_captured(safe_git_cmd(*cmd, config=("core.quotepath=off",)), cwd=root, env=safe_git_env(), timeout=10)
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}
    if out.returncode != 0:
        return {}
    tokens = [t for t in out.stdout.decode("utf-8", "replace").split("\0") if t]
    renames: dict[str, str] = {}
    i = 0
    while i < len(tokens):
        st = tokens[i]
        i += 1
        if st[0] in ("R", "C"):
            if i + 1 >= len(tokens):
                break
            old_p, new_p = tokens[i], tokens[i + 1]
            i += 2
            if st[0] == "R":
                renames[old_p] = new_p
        else:
            if i >= len(tokens):
                break
            i += 1
    return renames


def _read_disk_text_checked(
    root: Path,
    rel_path: str,
    source: SourcePolicy | None,
) -> tuple[str | None, str | None]:
    try:
        norm = _norm_rel(rel_path)
    except ValueError:
        return None, f"Đường dẫn tệp không hợp lệ: {rel_path!r}"
    if source is not None:
        if not source.allows(norm):
            return None, None
        try:
            target = source.resolve(norm)
            if not target.is_file():
                return None, None
            return source.read(norm, target).decode("utf-8", "replace"), None
        except FileNotFoundError:
            return None, None
        except (ApiError, OSError) as exc:
            return None, f"Không đọc được tệp `{norm}`: {type(exc).__name__}"
    try:
        safe_project_path(root, norm)
        _, text = read_contained_text(root, norm, max_bytes=MAX_MODEL_SOURCE_BYTES)
        return text, None
    except FileNotFoundError:
        return None, None
    except (ApiError, UnsafeProjectPathError, OSError, ValueError) as exc:
        return None, f"Không đọc được tệp `{norm}`: {type(exc).__name__}"


def _read_disk_text(root: Path, rel_path: str, source: SourcePolicy | None) -> str | None:
    text, _err = _read_disk_text_checked(root, rel_path, source)
    return text


def _target_exists_on_disk(root: Path, rel_path: str, source: SourcePolicy | None) -> tuple[bool, bool]:
    """Trả `(exists, is_dir)` cho tệp hoặc thư mục nằm an toàn trong gốc dự án."""
    try:
        norm = _norm_rel(rel_path)
    except ValueError:
        return False, False
    if source is not None:
        try:
            resolved = source.resolve(norm)
            return resolved.exists(), resolved.is_dir()
        except (ApiError, OSError):
            return False, False
    try:
        target = safe_project_path(root, norm)
        if target.is_symlink():
            return False, False
        return target.exists(), target.is_dir()
    except (ApiError, OSError):
        return False, False


def _file_exists_on_disk(root: Path, rel_path: str, source: SourcePolicy | None) -> bool:
    exists, _is_dir = _target_exists_on_disk(root, rel_path, source)
    return exists


def _walk_project_files(
    root: Path,
    exts: frozenset[str],
    source: SourcePolicy | None,
    *,
    max_files: int = _MAX_SCAN_FILES,
) -> list[str]:
    if not root.is_dir():
        return []
    doc_cfg_diag_exts = exts & (_DOC_EXTS | _CFG_EXTS | _DIAGRAM_EXTS)
    code_only_exts = exts - doc_cfg_diag_exts
    doc_found: list[str] = []
    code_found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(str(root), followlinks=False):
        cur_dir = Path(dirpath)
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in SKIP_DIRS and not (cur_dir / d).is_symlink()
        )
        for fname in sorted(filenames):
            ext = Path(fname).suffix.lower()
            if ext not in exts:
                continue
            fpath = cur_dir / fname
            if fpath.is_symlink():
                continue
            try:
                rel = fpath.relative_to(root).as_posix()
            except ValueError:
                continue
            if _is_skipped_drift_path(rel):
                continue
            if source is not None and not source.allows(rel):
                continue
            if ext in doc_cfg_diag_exts:
                if len(doc_found) < max_files:
                    doc_found.append(rel)
            elif ext in code_only_exts and len(code_found) < max(max_files, _MAX_CODE_SCAN_FILES):
                code_found.append(rel)
            if len(doc_found) >= max_files and (not code_only_exts or len(code_found) >= max(max_files, _MAX_CODE_SCAN_FILES)):
                return sorted(set(doc_found) | set(code_found))
    return sorted(set(doc_found) | set(code_found))


def _item_id(kind: str, doc_file: str, line: int | None, target: str) -> str:
    raw = f"{kind}|{doc_file}|{line or 0}|{target}"
    return f"dd_{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]}"


def _make_item(
    *,
    kind: str,
    status: str,
    doc_file: str,
    doc_line: int | None,
    target_ref: str,
    reason: str,
    code_file: str | None = None,
    code_line: int | None = None,
    base_sha: str | None = None,
    head_sha: str | None = None,
    candidate_renamed_to: str | None = None,
    yaml_json_key_drift: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": _item_id(kind, doc_file, doc_line, target_ref),
        "kind": kind,
        "status": status,
        "doc_file": doc_file,
        "doc_line": doc_line,
        "target_ref": target_ref,
        "code_file": code_file,
        "code_line": code_line,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "candidate_renamed_to": candidate_renamed_to,
        "reason": reason,
        "yaml_json_key_drift": yaml_json_key_drift,
    }


def _canonicalize_route_path(rpath: str) -> str:
    clean = (rpath or "").split("?", 1)[0].strip()
    if not clean.startswith("/"):
        clean = "/" + clean
    clean = _ROUTE_PARAM_RE.sub("{}", clean)
    if len(clean) > 1 and clean.endswith("/"):
        clean = clean.rstrip("/")
    return clean


def _register_route(
    head_routes: dict[str, list[tuple[str, str, int | None]]],
    rpath: str,
    method: str,
    rel: str,
    line_no: int | None,
) -> None:
    entry = (method.upper(), rel, line_no)
    for key in {rpath, _canonicalize_route_path(rpath)}:
        bucket = head_routes.setdefault(key, [])
        if entry not in bucket:
            bucket.append(entry)


def _collect_symbol_index(
    store: GraphStore | None,
    root: Path,
    head_code_texts: dict[str, str],
    base_code_texts: dict[str, str],
    indexed_files: set[str],
    source: SourcePolicy | None,
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]], dict[str, list[tuple[str, str, int | None]]], set[str], str | None]:
    """Thu thập chỉ mục symbol & route từ `graph.db`, mã nguồn head trên đĩa và bản base."""
    head_syms: dict[str, list[dict[str, Any]]] = {}
    base_syms: dict[str, list[dict[str, Any]]] = {}
    head_routes: dict[str, list[tuple[str, str, int | None]]] = {}  # path -> [(method, file, line)]
    unindexed_files: set[str] = set()

    if store is not None:
        try:
            for r in store.conn.execute(
                "SELECT n.nhan, n.ten_day_du, n.loai_nut, n.dong_bat_dau, n.chu_ky, t.duong_dan_tuong_doi"
                " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository')"
            ):
                rel = str(r[5])
                if source is not None and not source.allows(rel):
                    continue
                kind_s = str(r[2])
                if kind_s == "route":
                    m_rt = _STORED_ROUTE_LABEL_RE.match(str(r[0]).strip())
                    if m_rt:
                        _register_route(head_routes, m_rt.group(2), m_rt.group(1), rel, r[3])
                rec = {
                    "name": str(r[0]),
                    "qname": str(r[1]),
                    "kind": kind_s,
                    "line": r[3],
                    "signature": r[4],
                    "file": rel,
                    "indexed": True,
                }
                head_syms.setdefault(rec["name"], []).append(rec)
                if rec["qname"] != rec["name"]:
                    head_syms.setdefault(rec["qname"], []).append(rec)
        except sqlite3.Error as exc:
            return {}, {}, {}, set(), f"graph_db_unavailable: {type(exc).__name__}"

    head_spans_by_file: dict[str, list[Any]] = {}
    for rel, text in head_code_texts.items():
        is_idx = not indexed_files or rel in indexed_files
        if indexed_files and rel not in indexed_files:
            unindexed_files.add(rel)
        spans = bytes_spans(text.encode("utf-8", "replace"), rel) or []
        head_spans_by_file[rel] = spans
        for sp in spans:
            rec = {
                "name": sp.name,
                "qname": sp.name,
                "kind": sp.kind,
                "line": sp.start,
                "signature": sp.signature,
                "file": rel,
                "indexed": is_idx,
            }
            existing = head_syms.get(sp.name, [])
            if not any(e["file"] == rel and e["kind"] == sp.kind for e in existing):
                head_syms.setdefault(sp.name, []).append(rec)
        for line_no, ln in enumerate(text.splitlines(), start=1):
            for rm in _ROUTE_DECORATOR_RE.finditer(ln):
                _register_route(head_routes, rm.group(2), rm.group(1), rel, line_no)
            for nm in _NEST_ROUTE_RE.finditer(ln):
                rpath = "/" + (nm.group(2) or "").lstrip("/")
                _register_route(head_routes, rpath, nm.group(1), rel, line_no)

    for rel, text in base_code_texts.items():
        if rel in head_spans_by_file and head_code_texts.get(rel) == text:
            spans = head_spans_by_file[rel]
        else:
            spans = bytes_spans(text.encode("utf-8", "replace"), rel) or []
        for sp in spans:
            base_syms.setdefault(sp.name, []).append({
                "name": sp.name,
                "kind": sp.kind,
                "line": sp.start,
                "signature": sp.signature,
                "file": rel,
            })

    return head_syms, base_syms, head_routes, unindexed_files, None


def _compare_yaml_json_keys(
    cfg_path: str,
    base_keys: dict[str, str],
    head_keys: dict[str, str],
    *,
    base_sha: str | None,
    head_sha: str | None,
    include_ok: bool,
) -> list[dict[str, Any]]:
    """So đường khóa YAML/JSON giữa base và head; TUYỆT ĐỐI không đọc/trả giá trị cấu hình."""
    items: list[dict[str, Any]] = []
    removed = sorted(k for k in base_keys if k not in head_keys)
    added = sorted(k for k in head_keys if k not in base_keys)
    paired_removed: set[str] = set()
    paired_added: set[str] = set()

    for rk in removed:
        r_parent = rk.rsplit(".", 1)[0] if "." in rk else ""
        r_type = base_keys[rk]
        cands = [
            ak for ak in added
            if ak not in paired_added
            and (ak.rsplit(".", 1)[0] if "." in ak else "") == r_parent
            and head_keys[ak] == r_type
        ]
        if len(cands) == 1:
            ak = cands[0]
            paired_removed.add(rk)
            paired_added.add(ak)
            items.append(_make_item(
                kind="yaml_json_key_drift",
                status="renamed",
                doc_file=cfg_path,
                doc_line=None,
                target_ref=rk,
                code_file=cfg_path,
                base_sha=base_sha,
                head_sha=head_sha,
                candidate_renamed_to=ak,
                reason=f"Khóa cấu hình `{rk}` đổi tên thành `{ak}` (giá trị đã ẩn).",
                yaml_json_key_drift={
                    "key_path": rk,
                    "change": "renamed",
                    "old_key_path": rk,
                    "new_key_path": ak,
                    "values_redacted": True,
                },
            ))

    for rk in removed:
        if rk in paired_removed:
            continue
        items.append(_make_item(
            kind="yaml_json_key_drift",
            status="missing_target",
            doc_file=cfg_path,
            doc_line=None,
            target_ref=rk,
            code_file=cfg_path,
            base_sha=base_sha,
            head_sha=head_sha,
            reason=f"Khóa cấu hình `{rk}` đã bị xóa ở bản mới (giá trị đã ẩn).",
            yaml_json_key_drift={
                "key_path": rk,
                "change": "removed",
                "old_key_path": rk,
                "new_key_path": None,
                "values_redacted": True,
            },
        ))

    for k in sorted(set(base_keys) & set(head_keys)):
        if base_keys[k] != head_keys[k]:
            items.append(_make_item(
                kind="yaml_json_key_drift",
                status="conflict",
                doc_file=cfg_path,
                doc_line=None,
                target_ref=k,
                code_file=cfg_path,
                base_sha=base_sha,
                head_sha=head_sha,
                reason=f"Khóa `{k}` đổi kiểu cấu trúc ({base_keys[k]} -> {head_keys[k]}, giá trị đã ẩn).",
                yaml_json_key_drift={
                    "key_path": k,
                    "change": "type_changed",
                    "old_key_path": k,
                    "new_key_path": k,
                    "values_redacted": True,
                },
            ))

    if include_ok:
        for ak in added:
            if ak in paired_added:
                continue
            items.append(_make_item(
                kind="yaml_json_key_drift",
                status="ok",
                doc_file=cfg_path,
                doc_line=None,
                target_ref=ak,
                code_file=cfg_path,
                base_sha=base_sha,
                head_sha=head_sha,
                reason=f"Thêm khóa cấu hình mới `{ak}` (giá trị đã ẩn).",
                yaml_json_key_drift={
                    "key_path": ak,
                    "change": "added",
                    "old_key_path": None,
                    "new_key_path": ak,
                    "values_redacted": True,
                },
            ))
    return items


def _resolve_doc_target_path(doc_file: str, raw_target: str) -> str | None:
    if raw_target.startswith("/"):
        cand = raw_target.lstrip("/")
    else:
        doc_dir = posixpath.dirname(doc_file)
        cand = posixpath.normpath(posixpath.join(doc_dir, raw_target))
    if not cand or cand == "." or ".." in cand.split("/"):
        return None
    return cand


def _should_suppress_unindexed(resolved: str, *, is_dir: bool, docs_indexed: bool) -> bool:
    if is_dir:
        return True
    ext = Path(resolved).suffix.lower()
    if ext in _DOC_EXTS:
        return not docs_indexed
    return bool(ext in _NON_CODE_DOC_EXTS or not ext)


def _resolve_doc_target_with_fallback(
    root: Path,
    resolved: str,
    head_texts: dict[str, str],
    source: SourcePolicy | None,
) -> tuple[str, bool, bool]:
    """Kiểm tra tồn tại đích (tệp, thư mục, hoặc liên kết Jekyll/MkDocs bỏ đuôi `.md`)."""
    if resolved in head_texts:
        return resolved, True, False
    exists, is_dir = _target_exists_on_disk(root, resolved, source)
    if exists:
        return resolved, True, is_dir
    if not Path(resolved).suffix:
        for alt in (f"{resolved}.md", f"{resolved}/README.md", f"{resolved}/index.md"):
            if alt in head_texts:
                return alt, True, False
            alt_exists, alt_dir = _target_exists_on_disk(root, alt, source)
            if alt_exists:
                return alt, True, alt_dir
    return resolved, False, False


def _check_markdown_links(
    doc_file: str,
    parsed_doc: _ParsedDoc,
    *,
    root: Path,
    head_doc_headings: dict[str, dict[str, int]],
    head_texts: dict[str, str],
    indexed_files: set[str],
    docs_indexed: bool = False,
    renames: dict[str, str],
    base_sha: str | None,
    head_sha: str | None,
    source: SourcePolicy | None,
    include_ok: bool,
) -> tuple[list[dict[str, Any]], int]:
    items: list[dict[str, Any]] = []
    ok_cnt = 0
    for line_no, _label, raw_target in parsed_doc.links:
        if raw_target.startswith(("http://", "https://", "mailto:", "tel:", "data:", "javascript:")):
            continue
        target_path, _, fragment = raw_target.partition("#")
        if not target_path:
            if fragment:
                slug = fragment.lower()
                if slug in parsed_doc.headings:
                    ok_cnt += 1
                    if include_ok:
                        items.append(_make_item(
                            kind="markdown_link", status="ok", doc_file=doc_file, doc_line=line_no,
                            target_ref=raw_target, code_file=doc_file, code_line=parsed_doc.headings[slug],
                            base_sha=base_sha, head_sha=head_sha, reason="Neo tiêu đề nội bộ hợp lệ.",
                        ))
                else:
                    items.append(_make_item(
                        kind="markdown_link", status="missing_target", doc_file=doc_file, doc_line=line_no,
                        target_ref=raw_target, code_file=doc_file, base_sha=base_sha, head_sha=head_sha,
                        reason=f"Không tìm thấy tiêu đề `#{fragment}` trong `{doc_file}` (bỏ qua comment HTML).",
                    ))
            continue

        resolved = _resolve_doc_target_path(doc_file, target_path)
        if resolved is None:
            items.append(_make_item(
                kind="markdown_link", status="missing_target", doc_file=doc_file, doc_line=line_no,
                target_ref=raw_target, base_sha=base_sha, head_sha=head_sha,
                reason="Liên kết trỏ ra ngoài phạm vi dự án.",
            ))
            continue
        if source is not None and not source.allows(resolved):
            continue

        resolved, exists_head, is_dir = _resolve_doc_target_with_fallback(root, resolved, head_texts, source)
        if not exists_head:
            if resolved in renames:
                items.append(_make_item(
                    kind="markdown_link", status="renamed", doc_file=doc_file, doc_line=line_no,
                    target_ref=raw_target, code_file=renames[resolved], base_sha=base_sha, head_sha=head_sha,
                    candidate_renamed_to=renames[resolved],
                    reason=f"Đích `{resolved}` đã đổi tên thành `{renames[resolved]}`.",
                ))
            else:
                items.append(_make_item(
                    kind="markdown_link", status="missing_target", doc_file=doc_file, doc_line=line_no,
                    target_ref=raw_target, base_sha=base_sha, head_sha=head_sha,
                    reason=f"Tệp đích `{resolved}` không tồn tại (đã bị xóa hoặc sai đường dẫn).",
                ))
            continue

        if (
            indexed_files
            and resolved not in indexed_files
            and not _should_suppress_unindexed(resolved, is_dir=is_dir, docs_indexed=docs_indexed)
        ):
            items.append(_make_item(
                kind="markdown_link", status="unindexed", doc_file=doc_file, doc_line=line_no,
                target_ref=raw_target, code_file=resolved, base_sha=base_sha, head_sha=head_sha,
                reason=f"Tệp `{resolved}` tồn tại trên đĩa nhưng chưa được lập chỉ mục vào đồ thị.",
            ))
            continue

        if fragment:
            target_headings = head_doc_headings.get(resolved)
            if target_headings is not None and fragment.lower() not in target_headings:
                items.append(_make_item(
                    kind="markdown_link", status="missing_target", doc_file=doc_file, doc_line=line_no,
                    target_ref=raw_target, code_file=resolved, base_sha=base_sha, head_sha=head_sha,
                    reason=f"Không tìm thấy mục `#{fragment}` trong `{resolved}`.",
                ))
                continue

        ok_cnt += 1
        if include_ok:
            items.append(_make_item(
                kind="markdown_link", status="ok", doc_file=doc_file, doc_line=line_no,
                target_ref=raw_target, code_file=resolved, base_sha=base_sha, head_sha=head_sha,
                reason="Liên kết tài liệu khớp đích.",
            ))
    return items, ok_cnt


def _find_renamed_symbol(
    sym_name: str,
    base_syms: dict[str, list[dict[str, Any]]],
    head_syms: dict[str, list[dict[str, Any]]],
    renamed_map: dict[str, str],
) -> str | None:
    if sym_name in renamed_map:
        return renamed_map[sym_name]
    base_list = base_syms.get(sym_name)
    if not base_list:
        return None
    b = base_list[0]
    b_file = b["file"]
    cands = [
        h_name for h_name, h_list in head_syms.items()
        if h_name != sym_name
        and any(
            h["file"] == b_file and h["kind"] == b["kind"] and h_name not in base_syms
            for h in h_list
        )
    ]
    if len(cands) == 1:
        return cands[0]
    best = [c for c in cands if SequenceMatcher(None, sym_name, c).ratio() >= 0.5]
    return best[0] if len(best) == 1 else None


def _eval_route_ref(
    doc_file: str,
    line_no: int,
    tok: str,
    method: str,
    rpath: str,
    *,
    head_routes: dict[str, list[tuple[str, str, int | None]]],
    base_sha: str | None,
    head_sha: str | None,
    include_ok: bool,
) -> tuple[dict[str, Any] | None, int]:
    r_hits = head_routes.get(rpath) or head_routes.get(_canonicalize_route_path(rpath))
    if r_hits:
        if any(hm == method for hm, _, _ in r_hits):
            if include_ok:
                _, rf, rl = r_hits[0]
                return _make_item(
                    kind="symbol_ref", status="ok", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, code_file=rf, code_line=rl, base_sha=base_sha, head_sha=head_sha,
                    reason="Route API khớp mã nguồn.",
                ), 1
            return None, 1
        hm, rf, rl = r_hits[0]
        return _make_item(
            kind="symbol_ref", status="conflict", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, code_file=rf, code_line=rl, base_sha=base_sha, head_sha=head_sha,
            reason=f"Tài liệu ghi `{method} {rpath}` mâu thuẫn với phương thức `{hm}` trong mã.",
        ), 0
    if head_routes:
        return _make_item(
            kind="symbol_ref", status="missing_target", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, base_sha=base_sha, head_sha=head_sha,
            reason=f"Không tìm thấy route `{method} {rpath}` trong mã nguồn hiện tại.",
        ), 0
    return None, 0


def _eval_call_ref(
    doc_file: str,
    line_no: int,
    tok: str,
    raw_callee: str,
    raw_args: str,
    *,
    head_syms: dict[str, list[dict[str, Any]]],
    base_syms: dict[str, list[dict[str, Any]]],
    indexed_files: set[str],
    symbol_renames: dict[str, str],
    base_sha: str | None,
    head_sha: str | None,
) -> tuple[dict[str, Any] | None, int]:
    fn_name = raw_callee.rsplit(".", 1)[-1]
    doc_argc = len([a for a in raw_args.split(",") if a.strip()]) if raw_args else 0
    matches = head_syms.get(raw_callee) or head_syms.get(fn_name, [])
    if "." in raw_callee and matches:
        qual_suffix = f".{raw_callee}"
        narrowed = [
            m for m in matches
            if m["qname"] == raw_callee or m["qname"].endswith(qual_suffix)
        ]
        if narrowed:
            matches = narrowed
    if matches:
        indexed_matches = [m for m in matches if m["indexed"]]
        if not indexed_matches:
            m0 = matches[0]
            return _make_item(
                kind="symbol_ref", status="unindexed", doc_file=doc_file, doc_line=line_no,
                target_ref=tok, code_file=m0["file"], code_line=m0["line"],
                base_sha=base_sha, head_sha=head_sha,
                reason=f"Hàm `{fn_name}` có trên đĩa tại `{m0['file']}` nhưng chưa index vào đồ thị.",
            ), 0
        if raw_args:
            checked_contracts = [
                (m, _parse_contract_signature(m.get("signature"), rel_path=m["file"], node_kind=m["kind"]))
                for m in indexed_matches
            ]
            any_compatible = any(
                c.unparseable
                or (doc_argc >= c.required_pos_count and (c.max_pos_count is None or doc_argc <= c.max_pos_count))
                for _, c in checked_contracts
            )
            if not any_compatible:
                m0, _contract = checked_contracts[0]
                return _make_item(
                    kind="symbol_ref", status="conflict", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, code_file=m0["file"], code_line=m0["line"],
                    base_sha=base_sha, head_sha=head_sha,
                    reason=f"Tài liệu gọi `{tok}` ({doc_argc} đối số) mâu thuẫn với chữ ký `{m0.get('signature')}`.",
                ), 0
        return None, 1
    renamed_to = _find_renamed_symbol(fn_name, base_syms, head_syms, symbol_renames)
    if renamed_to:
        return _make_item(
            kind="symbol_ref", status="renamed", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, base_sha=base_sha, head_sha=head_sha,
            candidate_renamed_to=renamed_to,
            reason=f"Ký hiệu `{fn_name}` đã đổi tên thành `{renamed_to}`.",
        ), 0
    if fn_name in base_syms or not indexed_files:
        return _make_item(
            kind="symbol_ref", status="missing_target", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, base_sha=base_sha, head_sha=head_sha,
            reason=f"Không tìm thấy hàm `{fn_name}` trong mã nguồn hiện tại.",
        ), 0
    return None, 0


def _eval_file_or_ident_ref(
    doc_file: str,
    line_no: int,
    tok: str,
    *,
    root: Path,
    head_syms: dict[str, list[dict[str, Any]]],
    base_syms: dict[str, list[dict[str, Any]]],
    head_texts: dict[str, str],
    indexed_files: set[str],
    docs_indexed: bool = False,
    indexed_basenames: set[str] | None = None,
    head_basenames: set[str] | None = None,
    renames: dict[str, str],
    symbol_renames: dict[str, str],
    all_head_cfg_flat: dict[str, str],
    all_base_cfg_flat: dict[str, str],
    base_sha: str | None,
    head_sha: str | None,
    source: SourcePolicy | None,
) -> tuple[dict[str, Any] | None, int]:
    m_fs = _FILE_SYM_RE.match(tok)
    if m_fs:
        rel_f, sym = m_fs.group(1), m_fs.group(2)
        if source is not None and not source.allows(rel_f):
            return None, 0
        matches = [s for s in head_syms.get(sym, []) if s["file"] == rel_f]
        if matches:
            if not matches[0]["indexed"]:
                return _make_item(
                    kind="symbol_ref", status="unindexed", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, code_file=rel_f, code_line=matches[0]["line"],
                    base_sha=base_sha, head_sha=head_sha,
                    reason=f"Ký hiệu `{sym}` có trên đĩa tại `{rel_f}` nhưng chưa index vào đồ thị.",
                ), 0
            return None, 1
        return _make_item(
            kind="symbol_ref", status="missing_target", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, code_file=rel_f, base_sha=base_sha, head_sha=head_sha,
            reason=f"Không tìm thấy ký hiệu `{sym}` trong `{rel_f}`.",
        ), 0

    m_fp = _FILE_PATH_RE.match(tok)
    if m_fp:
        cand = m_fp.group(1)
        if source is not None and not source.allows(cand):
            return None, 0
        exists, is_dir = _target_exists_on_disk(root, cand, source)
        if cand in head_texts or exists:
            if (
                indexed_files
                and cand not in indexed_files
                and not _should_suppress_unindexed(cand, is_dir=is_dir, docs_indexed=docs_indexed)
            ):
                return _make_item(
                    kind="symbol_ref", status="unindexed", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, code_file=cand, base_sha=base_sha, head_sha=head_sha,
                    reason=f"Tệp `{cand}` tồn tại trên đĩa nhưng chưa index vào đồ thị.",
                ), 0
            return None, 1
        if "/" not in cand and (
            (indexed_basenames is not None and cand in indexed_basenames)
            or (head_basenames is not None and cand in head_basenames)
        ):
            return None, 1
        if cand in renames:
            return _make_item(
                kind="symbol_ref", status="renamed", doc_file=doc_file, doc_line=line_no,
                target_ref=tok, code_file=renames[cand], base_sha=base_sha, head_sha=head_sha,
                candidate_renamed_to=renames[cand],
                reason=f"Tệp `{cand}` đã đổi tên thành `{renames[cand]}`.",
            ), 0
        return _make_item(
            kind="symbol_ref", status="missing_target", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, base_sha=base_sha, head_sha=head_sha,
            reason=f"Tệp tham chiếu `{cand}` không còn tồn tại.",
        ), 0

    if "." in tok and tok in all_base_cfg_flat and tok not in all_head_cfg_flat:
        return _make_item(
            kind="yaml_json_key_drift", status="missing_target", doc_file=doc_file, doc_line=line_no,
            target_ref=tok, code_file=all_base_cfg_flat[tok], base_sha=base_sha, head_sha=head_sha,
            reason=f"Khóa cấu hình `{tok}` được nhắc trong tài liệu không còn tồn tại (giá trị đã ẩn).",
            yaml_json_key_drift={
                "key_path": tok,
                "change": "removed",
                "old_key_path": tok,
                "new_key_path": None,
                "values_redacted": True,
            },
        ), 0

    m_id = _BARE_IDENT_RE.match(tok)
    if m_id:
        ident = m_id.group(1)
        if ident in head_syms:
            if not head_syms[ident][0]["indexed"]:
                return _make_item(
                    kind="symbol_ref", status="unindexed", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, code_file=head_syms[ident][0]["file"],
                    code_line=head_syms[ident][0]["line"], base_sha=base_sha, head_sha=head_sha,
                    reason=f"Ký hiệu `{ident}` tồn tại trên đĩa nhưng chưa index vào đồ thị.",
                ), 0
            return None, 1
        if ident in base_syms:
            renamed_to = _find_renamed_symbol(ident, base_syms, head_syms, symbol_renames)
            if renamed_to:
                return _make_item(
                    kind="symbol_ref", status="renamed", doc_file=doc_file, doc_line=line_no,
                    target_ref=tok, base_sha=base_sha, head_sha=head_sha,
                    candidate_renamed_to=renamed_to,
                    reason=f"Ký hiệu `{ident}` đã đổi tên thành `{renamed_to}`.",
                ), 0
            return _make_item(
                kind="symbol_ref", status="missing_target", doc_file=doc_file, doc_line=line_no,
                target_ref=tok, base_sha=base_sha, head_sha=head_sha,
                reason=f"Ký hiệu `{ident}` có ở bản cũ nhưng không còn trong bản mới.",
            ), 0
    return None, 0


def _check_code_refs_in_doc(
    doc_file: str,
    parsed_doc: _ParsedDoc,
    *,
    root: Path,
    head_syms: dict[str, list[dict[str, Any]]],
    base_syms: dict[str, list[dict[str, Any]]],
    head_routes: dict[str, list[tuple[str, str, int | None]]],
    head_texts: dict[str, str],
    indexed_files: set[str],
    docs_indexed: bool = False,
    indexed_basenames: set[str] | None = None,
    head_basenames: set[str] | None = None,
    renames: dict[str, str],
    symbol_renames: dict[str, str],
    head_cfg_keys: dict[str, dict[str, str]],
    base_cfg_keys: dict[str, dict[str, str]],
    base_sha: str | None,
    head_sha: str | None,
    source: SourcePolicy | None,
    include_ok: bool,
) -> tuple[list[dict[str, Any]], int]:
    items: list[dict[str, Any]] = []
    ok_cnt = 0
    seen_refs: set[tuple[int, str]] = set()
    all_head_cfg_flat = {k: fp for fp, km in head_cfg_keys.items() for k in km}
    all_base_cfg_flat = {k: fp for fp, km in base_cfg_keys.items() for k in km}

    for line_no, tok in parsed_doc.code_refs:
        if (line_no, tok) in seen_refs:
            continue
        seen_refs.add((line_no, tok))
        m_route = _ROUTE_BACKTICK_RE.match(tok)
        if m_route:
            it, inc = _eval_route_ref(
                doc_file, line_no, tok, m_route.group(1).upper(), m_route.group(2),
                head_routes=head_routes, base_sha=base_sha, head_sha=head_sha, include_ok=include_ok,
            )
        else:
            m_call = _CALL_BACKTICK_RE.match(tok)
            if m_call:
                it, inc = _eval_call_ref(
                    doc_file, line_no, tok, m_call.group(1), m_call.group(2).strip(),
                    head_syms=head_syms, base_syms=base_syms, indexed_files=indexed_files,
                    symbol_renames=symbol_renames, base_sha=base_sha, head_sha=head_sha,
                )
            else:
                it, inc = _eval_file_or_ident_ref(
                    doc_file, line_no, tok, root=root, head_syms=head_syms, base_syms=base_syms,
                    head_texts=head_texts, indexed_files=indexed_files, docs_indexed=docs_indexed,
                    indexed_basenames=indexed_basenames, head_basenames=head_basenames, renames=renames,
                    symbol_renames=symbol_renames, all_head_cfg_flat=all_head_cfg_flat,
                    all_base_cfg_flat=all_base_cfg_flat, base_sha=base_sha, head_sha=head_sha, source=source,
                )
        if it is not None:
            items.append(it)
        ok_cnt += inc
    return items, ok_cnt


def _check_diagram_source(
    store: GraphStore,
    doc_file: str,
    start_line: int,
    diagram_text: str,
    diagram_format: str,
    *,
    base_sha: str | None,
    head_sha: str | None,
    source: SourcePolicy | None,
    warnings: list[str] | None = None,
    parse_errors: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    try:
        diff = diff_diagram_with_graph(
            store,
            source_text=diagram_text,
            diagram_format=diagram_format,
            source=source,
        )
    except (ValueError, ApiError) as exc:
        msg = f"Không kiểm tra được sơ đồ `{doc_file}` (dòng {start_line}): {exc}"
        if warnings is not None:
            warnings.append(msg)
        if parse_errors is not None:
            parse_errors.append({"file": doc_file, "line": start_line, "kind": "diagram_parse_error", "message": msg})
        return items
    if diff.get("security_blocked"):
        violations = [str(v) for v in (diff.get("security_violations") or [])]
        is_parse = any(
            v.startswith(("invalid_json:", "invalid_xml:", "diagram_size_limit_exceeded"))
            for v in violations
        )
        kind = "diagram_parse_error" if is_parse else "diagram_security_blocked"
        msg = (
            f"Lỗi cú pháp/kích thước sơ đồ `{doc_file}` (dòng {start_line}): {', '.join(violations)}"
            if is_parse
            else f"Sơ đồ `{doc_file}` (dòng {start_line}) chứa cấu trúc bị chặn bảo mật."
        )
        if warnings is not None:
            warnings.append(msg)
        if parse_errors is not None:
            parse_errors.append({"file": doc_file, "line": start_line, "kind": kind, "message": msg})
        items.append(_make_item(
            kind="diagram_ref", status="conflict", doc_file=doc_file, doc_line=start_line,
            target_ref=doc_file, base_sha=base_sha, head_sha=head_sha, reason=msg,
        ))
        return items
    diff_rows = diff.get("items") or []
    summary = diff.get("summary") or {}
    matched_count = int(summary.get("matched", 0) or 0) + sum(
        1 for r in diff_rows if r.get("status") in ("matched", "reversed")
    )
    # Sơ đồ Mermaid thuần khái niệm (0 nút khớp với bất kỳ tệp/ký hiệu nào của kho) không nên tạo chuỗi `missing_target` giả.
    is_conceptual_mermaid = diagram_format == "mermaid" and matched_count == 0

    for row in diff_rows:
        st = row.get("status")
        if st == "reversed":
            src = row.get("diagram_source") or ""
            dst = row.get("diagram_target") or ""
            items.append(_make_item(
                kind="diagram_ref", status="conflict", doc_file=doc_file, doc_line=start_line,
                target_ref=f"{src} -> {dst}", code_file=row.get("evidence_file"),
                code_line=row.get("evidence_line"), base_sha=base_sha, head_sha=head_sha,
                reason=str(row.get("note") or f"Chiều cạnh `{src} -> {dst}` ngược với đồ thị."),
            ))
        elif st in ("extra_in_diagram", "unmapped_node"):
            if is_conceptual_mermaid:
                continue
            target = str(row.get("label") or row.get("diagram_source") or row.get("diagram_id") or "")
            if target:
                if diagram_format == "mermaid" and len(target.split()) >= 3 and "/" not in target and "." not in target:
                    continue
                items.append(_make_item(
                    kind="diagram_ref", status="missing_target", doc_file=doc_file, doc_line=start_line,
                    target_ref=target, base_sha=base_sha, head_sha=head_sha,
                    reason=str(row.get("note") or f"Nút sơ đồ `{target}` không khớp với đồ thị."),
                ))
    return items


def _resolve_doc_drift_shas(
    root_path: Path,
    base_ref: str | None,
    head_ref: str | None,
) -> tuple[str | None, str | None, str | None]:
    has_git = (root_path / ".git").exists()
    base_sha: str | None = None
    head_sha: str | None = None
    if base_ref is not None:
        if not has_git or not is_safe_git_ref(base_ref):
            return None, None, f"Tham chiếu base không hợp lệ hoặc thiếu Git ({base_ref!r})."
        base_sha = resolve_git_sha(root_path, base_ref)
        if base_sha is None:
            return None, None, f"Thiếu commit base ({base_ref}); không tự gán sai lệch bằng 0."
    elif has_git:
        base_sha = resolve_git_sha(root_path, "HEAD")

    if head_ref is not None and head_ref not in ("working_tree", "worktree", "INDEX"):
        if not has_git or not is_safe_git_ref(head_ref):
            return base_sha, None, f"Tham chiếu head không hợp lệ ({head_ref!r})."
        head_sha = resolve_git_sha(root_path, head_ref)
        if head_sha is None:
            return base_sha, None, f"Thiếu commit head ({head_ref}); không tự gán sai lệch bằng 0."
    return base_sha, head_sha, None


def _git_changed_paths(root_path: Path, base_sha: str, head_sha: str | None) -> set[str] | None:
    """Lấy tập đường dẫn thay đổi/xóa/đổi tên giữa `base_sha` và `head_sha` (hoặc working tree)."""
    if not is_safe_git_ref(base_sha):
        return None
    if head_sha is not None and not is_safe_git_ref(head_sha):
        return None
    cmd = (
        safe_git_cmd("diff", "--name-only", "-M", base_sha, head_sha, "--")
        if head_sha is not None
        else safe_git_cmd("diff", "--name-only", "-M", base_sha, "--")
    )
    try:
        out = run_captured(cmd, cwd=root_path, env=safe_git_env(), timeout=15)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    changed: set[str] = set()
    for line in out.stdout.decode("utf-8", "replace").splitlines():
        raw = line.strip()
        if raw:
            try:
                changed.add(_norm_rel(raw))
            except ValueError:
                continue
    return changed


def _load_side_texts(
    root_path: Path,
    sha: str | None,
    provided_texts: dict[str, str] | None,
    source: SourcePolicy | None,
    *,
    allow_disk: bool,
    allowed_paths: set[str] | None = None,
) -> tuple[dict[str, str], list[str], list[dict[str, Any]]]:
    out: dict[str, str] = {}
    warnings: list[str] = []
    parse_errors: list[dict[str, Any]] = []
    all_exts = _DOC_EXTS | _CFG_EXTS | _CODE_EXTS | _DIAGRAM_EXTS
    if provided_texts is not None:
        for k, v in provided_texts.items():
            norm = _norm_rel(k)
            if source is None or source.allows(norm):
                out[norm] = v
        return out, warnings, parse_errors
    if sha is not None:
        tree = git_ls_tree_files(root_path, sha)
        if tree is None:
            msg = f"Lỗi/timeout khi chạy git ls-tree tại {sha}."
            warnings.append(msg)
            parse_errors.append({"file": sha, "line": None, "kind": "git_read_error", "message": msg})
            return out, warnings, parse_errors
        wanted = [
            p for p in tree
            if Path(p).suffix.lower() in all_exts
            and not _is_skipped_drift_path(p)
            and (allowed_paths is None or p in allowed_paths)
            and (source is None or source.allows(p))
        ]
        if allowed_paths is None and len(wanted) > _MAX_SCAN_FILES + _MAX_CODE_SCAN_FILES:
            doc_cfg_diag = [p for p in wanted if Path(p).suffix.lower() in (_DOC_EXTS | _CFG_EXTS | _DIAGRAM_EXTS)][:_MAX_SCAN_FILES]
            code_only = [p for p in wanted if Path(p).suffix.lower() in _CODE_EXTS][:_MAX_CODE_SCAN_FILES]
            wanted = sorted(set(doc_cfg_diag) | set(code_only))
        out.update(_git_show_texts_batch(root_path, sha, wanted))
        return out, warnings, parse_errors
    if allow_disk:
        for p in _walk_project_files(root_path, all_exts, source):
            txt, err = _read_disk_text_checked(root_path, p, source)
            if err is not None:
                warnings.append(err)
                parse_errors.append({"file": p, "line": None, "kind": "disk_read_error", "message": err})
            elif txt is not None:
                out[p] = txt
    return out, warnings, parse_errors


def _partition_side_texts(
    texts: dict[str, str],
    *,
    parse_docs: bool,
    side_label: str,
    base_sha: str | None = None,
    head_sha: str | None = None,
) -> tuple[
    dict[str, _ParsedDoc],
    dict[str, dict[str, int]],
    dict[str, dict[str, str]],
    dict[str, str],
    list[str],
    list[dict[str, Any]],
    list[dict[str, Any]],
]:
    docs: dict[str, _ParsedDoc] = {}
    headings: dict[str, dict[str, int]] = {}
    cfg_keys: dict[str, dict[str, str]] = {}
    code_texts: dict[str, str] = {}
    warnings: list[str] = []
    parse_errors: list[dict[str, Any]] = []
    cfg_error_items: list[dict[str, Any]] = []
    for rel, txt in texts.items():
        ext = Path(rel).suffix.lower()
        if parse_docs and ext in _DOC_EXTS:
            parsed = parse_markdown_safely(txt)
            docs[rel] = parsed
            headings[rel] = parsed.headings
        elif ext in _CFG_EXTS and not _is_helm_or_secret_cfg(rel, txt):
            km = parse_config_key_paths(rel, txt)
            if km is None:
                msg = f"Lỗi cú pháp cấu hình YAML/JSON ({side_label}) tại `{rel}` (giá trị đã ẩn)."
                warnings.append(msg)
                parse_errors.append({"file": rel, "line": None, "kind": "config_parse_error", "message": msg})
                cfg_error_items.append(_make_item(
                    kind="yaml_json_key_drift", status="conflict", doc_file=rel, doc_line=None,
                    target_ref=rel, code_file=rel, base_sha=base_sha, head_sha=head_sha,
                    reason=msg,
                    yaml_json_key_drift={"key_path": rel, "change": "parse_error", "values_redacted": True},
                ))
            else:
                cfg_keys[rel] = km
        elif ext in _CODE_EXTS:
            code_texts[rel] = txt
    return docs, headings, cfg_keys, code_texts, warnings, parse_errors, cfg_error_items


def _doc_drift_incomparable(
    base_sha: str | None,
    head_sha: str | None,
    reason: str,
    warnings: list[str],
    parse_errors: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "base_sha": base_sha,
        "head_sha": head_sha,
        "comparable": False,
        "reason": reason,
        "items": [],
        "summary": {"missing_target": 0, "renamed": 0, "unindexed": 0, "conflict": 0, "yaml_json_key_drift": 0, "ok": 0},
        "warnings": warnings,
        "parse_errors": parse_errors,
    }


def analyze_doc_drift(
    store: GraphStore | None,
    root: Path,
    *,
    files: list[str] | None = None,
    base_ref: str | None = None,
    head_ref: str | None = None,
    base_texts: dict[str, str] | None = None,
    head_texts: dict[str, str] | None = None,
    renamed_symbols: list[dict[str, Any]] | None = None,
    source: SourcePolicy | None = None,
    include_ok: bool = False,
) -> dict[str, Any]:
    """Đối chiếu tài liệu Markdown, sơ đồ và khóa cấu hình YAML/JSON giữa hai phía base và head."""
    root_path = Path(root)
    base_sha, head_sha, sha_err = _resolve_doc_drift_shas(root_path, base_ref, head_ref)
    if sha_err is not None:
        return _doc_drift_incomparable(base_sha, head_sha, sha_err, [sha_err], [])

    eff_head_texts, h_warn, h_perr = _load_side_texts(root_path, head_sha, head_texts, source, allow_disk=True)
    # Ràng buộc đối xứng base vs head: chỉ tải ở phía base những tệp có mặt ở head hoặc thực sự đổi/xóa/đổi tên
    # so với base, tránh tình trạng 300 tệp đĩa bị đối chiếu với hàng nghìn tệp `git ls-tree` trên HEAD sạch.
    base_allowed_paths: set[str] | None = None
    renames = _git_renames(root_path, base_sha, head_sha) if base_sha is not None else {}
    if base_sha is not None and base_texts is None:
        changed_paths = _git_changed_paths(root_path, base_sha, head_sha)
        if changed_paths is not None:
            base_allowed_paths = set(eff_head_texts.keys()) | changed_paths | set(renames.keys())
    eff_base_texts, b_warn, b_perr = _load_side_texts(
        root_path, base_sha, base_texts, source, allow_disk=False, allowed_paths=base_allowed_paths,
    )
    warnings: list[str] = [*h_warn, *b_warn]
    parse_errors: list[dict[str, Any]] = [*h_perr, *b_perr]
    symbol_renames = {
        str(r["old_label"]): str(r["new_label"])
        for r in (renamed_symbols or [])
        if r.get("old_label") and r.get("new_label")
    }

    indexed_files: set[str] = set()
    docs_indexed = False
    if store is not None:
        try:
            indexed_files = {str(r[0]) for r in store.conn.execute("SELECT duong_dan_tuong_doi FROM tep")}
            docs_indexed = any(Path(p).suffix.lower() in _DOC_EXTS for p in indexed_files)
        except sqlite3.Error as exc:
            err_msg = f"graph_db_unavailable: Lỗi truy vấn bảng tep ({type(exc).__name__}); không thể xác định trạng thái index."
            warnings.append(err_msg)
            parse_errors.append({"file": "graph.db", "line": None, "kind": "graph_db_unavailable", "message": err_msg})
            return _doc_drift_incomparable(base_sha, head_sha, err_msg, warnings, parse_errors)

    indexed_basenames = {posixpath.basename(p) for p in indexed_files}
    head_basenames = {posixpath.basename(p) for p in eff_head_texts}

    selected_set = (
        {_norm_rel(f) for f in files if source is None or source.allows(_norm_rel(f))}
        if files is not None
        else None
    )
    head_docs, head_doc_headings, head_cfg_keys, head_code_texts, hw2, hp2, h_cfg_items = _partition_side_texts(
        eff_head_texts, parse_docs=True, side_label="head", base_sha=base_sha, head_sha=head_sha,
    )
    _, _, base_cfg_keys, base_code_texts, bw2, bp2, b_cfg_items = _partition_side_texts(
        eff_base_texts, parse_docs=False, side_label="base", base_sha=base_sha, head_sha=head_sha,
    )
    warnings.extend([*hw2, *bw2])
    parse_errors.extend([*hp2, *bp2])

    head_syms, base_syms, head_routes, _, sym_db_err = _collect_symbol_index(
        store, root_path, head_code_texts, base_code_texts, indexed_files, source,
    )
    if sym_db_err is not None:
        warnings.append(sym_db_err)
        parse_errors.append({"file": "graph.db", "line": None, "kind": "graph_db_unavailable", "message": sym_db_err})
        return _doc_drift_incomparable(base_sha, head_sha, sym_db_err, warnings, parse_errors)

    items: list[dict[str, Any]] = []
    for cfg_err_it in [*h_cfg_items, *b_cfg_items]:
        if selected_set is None or cfg_err_it["doc_file"] in selected_set:
            items.append(cfg_err_it)
    ok_cnt = 0

    for doc_file, parsed_doc in sorted(head_docs.items()):
        if selected_set is not None and doc_file not in selected_set:
            continue
        link_items, link_ok = _check_markdown_links(
            doc_file, parsed_doc, root=root_path, head_doc_headings=head_doc_headings,
            head_texts=eff_head_texts, indexed_files=indexed_files, docs_indexed=docs_indexed,
            renames=renames, base_sha=base_sha, head_sha=head_sha, source=source, include_ok=include_ok,
        )
        ref_items, ref_ok = _check_code_refs_in_doc(
            doc_file, parsed_doc, root=root_path, head_syms=head_syms, base_syms=base_syms,
            head_routes=head_routes, head_texts=eff_head_texts, indexed_files=indexed_files,
            docs_indexed=docs_indexed, indexed_basenames=indexed_basenames, head_basenames=head_basenames,
            renames=renames, symbol_renames=symbol_renames, head_cfg_keys=head_cfg_keys,
            base_cfg_keys=base_cfg_keys, base_sha=base_sha, head_sha=head_sha,
            source=source, include_ok=include_ok,
        )
        items.extend(link_items)
        items.extend(ref_items)
        ok_cnt += link_ok + ref_ok
        if store is not None:
            for m_line, m_text in parsed_doc.mermaid_blocks:
                items.extend(_check_diagram_source(
                    store, doc_file, m_line, m_text, "mermaid",
                    base_sha=base_sha, head_sha=head_sha, source=source,
                    warnings=warnings, parse_errors=parse_errors,
                ))

    for cfg_file in sorted(set(base_cfg_keys) & set(head_cfg_keys)):
        if selected_set is None or cfg_file in selected_set:
            items.extend(_compare_yaml_json_keys(
                cfg_file, base_cfg_keys[cfg_file], head_cfg_keys[cfg_file],
                base_sha=base_sha, head_sha=head_sha, include_ok=include_ok,
            ))

    if store is not None:
        for rel, txt in sorted(eff_head_texts.items()):
            ext = Path(rel).suffix.lower()
            if ext in _DIAGRAM_EXTS and (selected_set is None or rel in selected_set):
                items.extend(_check_diagram_source(
                    store, rel, 1, txt, ("mermaid" if ext == ".mmd" else ext.lstrip(".")),
                    base_sha=base_sha, head_sha=head_sha, source=source,
                    warnings=warnings, parse_errors=parse_errors,
                ))

    summary = {
        "missing_target": sum(1 for it in items if it["status"] == "missing_target"),
        "renamed": sum(1 for it in items if it["status"] == "renamed"),
        "unindexed": sum(1 for it in items if it["status"] == "unindexed"),
        "conflict": sum(1 for it in items if it["status"] == "conflict"),
        "yaml_json_key_drift": sum(1 for it in items if it["kind"] == "yaml_json_key_drift"),
        "ok": ok_cnt,
    }
    return {
        "base_sha": base_sha,
        "head_sha": head_sha,
        "comparable": True,
        "reason": None,
        "items": items,
        "summary": summary,
        "warnings": warnings,
        "parse_errors": parse_errors,
    }
