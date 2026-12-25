"""Đọc thay đổi từ Git, chỉ đọc: không bao giờ ghi vào `.git/` hay mã nguồn (spec §5.6).

Chỉ dùng rev-parse, diff, show, ls-files, config (chỉ đọc), luôn kèm `--no-optional-locks`,
`GIT_OPTIONAL_LOCKS=0`, `--no-textconv`, `--no-ext-diff`, và vô hiệu hoá checkout filter
(`-c filter.*.smudge= -c filter.*.clean= -c filter.*.process=` + từng driver cấu hình)
để kho lạ không tự làm mới index hoặc chạy filter/textconv bên ngoài.
"""
from __future__ import annotations

import difflib
import hashlib
import re
import stat
import subprocess
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Literal

from nexgraph_engine.analysis.changes.model import MAX_FILES as _MAX_FILES_DEFAULT  # noqa: F401  (đọc lại ở lúc gọi)
from nexgraph_engine.analysis.changes.model import ChangeSet, FileChange
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, GENERATED_SUFFIXES, SKIP_DIRS, language_of

MAX_FILES = _MAX_FILES_DEFAULT
TIMEOUT = 15
_BINARY_PROBE_BYTES = 8192
_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9._/^~@{}][A-Za-z0-9._/^~@{}-]{0,127}$")
_FILTER_KEY_RE = re.compile(r"^filter\.(.+)\.(clean|smudge|process)$")
GitDiffMode = Literal["head", "unstaged", "staged"]


class _GitError(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def validate_git_ref(ref: str) -> str:
    """Kiểm tra ref Git hợp lệ, chặn flag injection (`-`/`--`), ký tự điều khiển và `..`."""
    if not isinstance(ref, str) or not ref or "\0" in ref or any(ch.isspace() for ch in ref):
        raise ValueError(f"Git ref không hợp lệ: {ref!r}")
    if ref.startswith("-") or ".." in ref or "//" in ref or ref.endswith(".lock"):
        raise ValueError(f"Git ref không hợp lệ: {ref!r}")
    if not _SAFE_GIT_REF_RE.fullmatch(ref):
        raise ValueError(f"Git ref không hợp lệ: {ref!r}")
    return ref


def _validate_rel_path(root: Path, rel_path: str) -> str:
    if not isinstance(rel_path, str) or not rel_path or "\0" in rel_path:
        raise UnsafeProjectPathError(f"Đường dẫn tương đối không hợp lệ: {rel_path!r}")
    if "\\" in rel_path or PureWindowsPath(rel_path).drive:
        raise UnsafeProjectPathError(f"Đường dẫn tương đối không hợp lệ: {rel_path!r}")
    cleaned = rel_path
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    pure = PurePosixPath(cleaned)
    if not pure.parts or pure.is_absolute() or ".." in pure.parts:
        raise UnsafeProjectPathError(f"Đường dẫn thoát biên dự án: {rel_path!r}")
    canonical_root = Path(root).resolve()
    candidate = canonical_root.joinpath(*pure.parts)
    # Kiểm tra các thành phần thư mục cha hiện hữu trên đĩa không phải symlink thoát root.
    cur = canonical_root
    for part in pure.parts[:-1]:
        cur = cur / part
        try:
            st = cur.lstat()
        except FileNotFoundError:
            break
        except OSError as exc:
            raise UnsafeProjectPathError(f"Không kiểm tra được đường dẫn: {rel_path!r}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise UnsafeProjectPathError(f"Từ chối symlink trong đường dẫn: {rel_path!r}")
    try:
        st_leaf = candidate.lstat()
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise UnsafeProjectPathError(f"Không kiểm tra được đường dẫn: {rel_path!r}") from exc
    else:
        if stat.S_ISLNK(st_leaf.st_mode):
            raise UnsafeProjectPathError(f"Từ chối symlink: {rel_path!r}")
    return pure.as_posix()


def _disabled_filter_configs(root: Path, env: dict[str, str]) -> tuple[str, ...]:
    """Vô hiệu hoá mọi checkout filter (`smudge`/`clean`/`process`) & diff driver ngoài."""
    configs: list[str] = [
        "core.quotepath=off",
        "diff.external=",
        "filter.*.smudge=",
        "filter.*.clean=",
        "filter.*.process=",
    ]
    try:
        cfg_proc = run_captured(
            safe_git_cmd(
                "config",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process)$",
            ),
            cwd=root,
            env=env,
            timeout=TIMEOUT,
        )
    except FileNotFoundError:
        raise _GitError("no_git") from None
    except (OSError, subprocess.SubprocessError):
        return tuple(configs)

    if cfg_proc.returncode == 0:
        drivers: list[str] = []
        seen: set[str] = set()
        for raw_line in cfg_proc.stdout.decode("utf-8", "replace").splitlines():
            m = _FILTER_KEY_RE.match(raw_line.strip())
            if not m:
                continue
            driver = m.group(1)
            if driver and driver != "*" and driver not in seen and "=" not in driver and "\0" not in driver:
                seen.add(driver)
                drivers.append(driver)
        for driver in drivers:
            configs.append(f"filter.{driver}.smudge=")
            configs.append(f"filter.{driver}.clean=")
            configs.append(f"filter.{driver}.process=")
    return tuple(configs)


def _git_raw(
    root: Path,
    *args: str,
    disable_filters: bool = True,
    ok_codes: tuple[int, ...] = (0,),
) -> tuple[int, bytes]:
    env = safe_git_env()
    configs = _disabled_filter_configs(root, env) if disable_filters else ("core.quotepath=off",)
    try:
        out = run_captured(
            safe_git_cmd(*args, config=configs),
            cwd=root,
            env=env,
            timeout=TIMEOUT,
        )
    except FileNotFoundError:
        raise _GitError("no_git") from None
    except (OSError, subprocess.SubprocessError):
        raise _GitError("failed") from None
    if out.returncode not in ok_codes:
        raise _GitError("failed")
    return out.returncode, out.stdout


def _git(root: Path, *args: str, disable_filters: bool = True) -> str:
    _, stdout = _git_raw(root, *args, disable_filters=disable_filters)
    return stdout.decode("utf-8", "replace")


def _relevant(path: str) -> bool:
    parts = path.split("/")
    language = language_of(path)
    # Tệp cấu hình (W2) không phải mã: giữ hành vi trước W2, không chiếm chỗ trong giới hạn số tệp.
    return (language is not None and language not in CONFIG_LANGUAGES and not path.endswith(GENERATED_SUFFIXES)
            and not (set(parts[:-1]) & SKIP_DIRS))


def _parse_hunks_with_binary(
    diff: str,
    modified: set[str],
) -> tuple[dict[str, list[tuple[int, int]] | None], set[str]]:
    """Đoạn dòng (phía mới) theo từng tệp sửa và tập tệp nhị phân bị loại khỏi hunk văn bản."""
    header_to_path: dict[str, str] = {}
    for p in modified:
        header_to_path[f"diff --git {p} {p}"] = p
        header_to_path[f"diff --git a/{p} b/{p}"] = p
    out: dict[str, list[tuple[int, int]] | None] = {}
    binary_files: set[str] = set()
    current: str | None = None
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            current = header_to_path.get(line)
            if current is not None:
                out[current] = []
        elif current is not None and line.startswith("Binary files "):
            out.pop(current, None)
            binary_files.add(current)
            current = None
        elif current is not None and line.startswith("@@"):
            m = _HUNK.match(line)
            if not m:
                continue
            start, count = int(m.group(3)), int(m.group(4)) if m.group(4) is not None else 1
            rng = (start, start + count - 1) if count > 0 else (max(start, 1), start + 1)
            out[current].append(rng)  # type: ignore[union-attr]
    return out, binary_files


def _parse_hunks(diff: str, modified: set[str]) -> dict[str, list[tuple[int, int]] | None]:
    """Đoạn dòng (phía mới) theo từng tệp sửa; tệp nhị phân bị bỏ khỏi kết quả."""
    return _parse_hunks_with_binary(diff, modified)[0]


def _in_subdir(path: str, subdir: str | None) -> bool:
    if not subdir:
        return True
    prefix = subdir.strip("/")
    return not prefix or path == prefix or path.startswith(prefix + "/")


def _ensure_git_repo(root: Path) -> None:
    try:
        if not (root / ".git").exists():
            reason = "parent_repo" if _git(root, "rev-parse", "--show-prefix", disable_filters=False).strip() else "not_repo"
            raise _GitError(reason)
        if _git(root, "rev-parse", "--is-inside-work-tree", disable_filters=False).strip() != "true":
            raise _GitError("not_repo")
    except _GitError as e:
        raise _GitError("not_repo" if e.reason == "failed" else e.reason) from None


def _is_binary_bytes(data: bytes | None) -> bool:
    if not data:
        return False
    return b"\x00" in data[:_BINARY_PROBE_BYTES]


def _collect_status_entries(
    status: list[str],
    untracked: list[str],
    subdir: str | None,
) -> dict[str, FileChange]:
    entries: dict[str, FileChange] = {}
    i = 0
    while i < len(status) and status[i]:
        code = status[i][0]
        if code in "RC":
            old, new = status[i + 1], status[i + 2]
            i += 3
            if _relevant(new) and _in_subdir(new, subdir):
                entries[new] = FileChange(new, "R", old, None)
        else:
            path = status[i + 1]
            i += 2
            if _relevant(path) and _in_subdir(path, subdir):
                st = {"M": "M", "A": "A", "D": "D", "T": "M"}.get(code, "M")
                entries[path] = FileChange(path, st, None, None)  # type: ignore[arg-type]
    for p in untracked:
        if _relevant(p) and _in_subdir(p, subdir) and p not in entries:
            entries[p] = FileChange(p, "A", None, None)
    return entries


def _build_diff_args(
    mode: GitDiffMode,
    safe_ref: str,
    *,
    name_status: bool = False,
    unified: int = 0,
    path_spec: str | None = None,
) -> tuple[str, ...]:
    args: list[str] = ["diff", "--no-textconv", "--no-ext-diff"]
    if mode == "staged":
        args.append("--cached")
    if name_status:
        args.extend(["--name-status", "-z", "-M", "--relative"])
    else:
        args.extend([f"-U{unified}", "--no-color", "--no-prefix", "-M", "--relative"])
    if mode in ("head", "staged"):
        args.append(safe_ref)
    args.append("--")
    if path_spec is not None:
        args.append(path_spec)
    return tuple(args)


def git_changes_or_reason(
    root: Path,
    *,
    subdir: str | None = None,
    mode: GitDiffMode = "head",
    base_ref: str | None = None,
) -> tuple[ChangeSet | None, str | None]:
    """(ChangeSet, None) nếu dùng được Git, ngược lại (None, lý do: no_git | not_repo | parent_repo | no_commit | failed).

    - `mode="head"` (mặc định): so `HEAD` (hoặc `base_ref`) với working tree + tệp chưa theo dõi.
    - `mode="unstaged"`: so index với working tree + tệp chưa theo dõi (`wu@fdb32cca`).
    - `mode="staged"`: so `HEAD` (hoặc `base_ref`) với index (`--cached`).
    """
    if mode not in ("head", "unstaged", "staged"):
        raise ValueError(f"Chế độ git diff không hợp lệ: {mode!r}")
    safe_ref = validate_git_ref(base_ref) if base_ref is not None else "HEAD"
    root = Path(root)
    try:
        _ensure_git_repo(root)
        head: str | None = None
        try:
            head = _git(root, "rev-parse", "--verify", safe_ref, "--", disable_filters=False).strip()
        except _GitError as e:
            if e.reason == "no_git":
                raise
            if mode != "unstaged":
                raise _GitError("no_commit" if base_ref is None else "failed") from None

        name_args = _build_diff_args(mode, safe_ref, name_status=True)
        status = _git(root, *name_args).split("\0")
        untracked = (
            [p for p in _git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", disable_filters=False).split("\0") if p]
            if mode in ("head", "unstaged")
            else []
        )
        entries = _collect_status_entries(status, untracked, subdir)
        ordered = sorted(entries.values(), key=lambda f: f.path)
        truncated = len(ordered) > MAX_FILES
        ordered = ordered[:MAX_FILES]
        modified = {f.path for f in ordered if f.status == "M"}
        if modified:
            diff_args = _build_diff_args(mode, safe_ref, name_status=False, unified=0)
            diff = _git(root, *diff_args)
            hunks, binary_files = _parse_hunks_with_binary(diff, modified)
            result = []
            for f in ordered:
                if f.status != "M":
                    result.append(f)
                elif f.path in hunks:
                    result.append(FileChange(f.path, "M", None, hunks[f.path]))
                elif f.path in binary_files:
                    continue  # nhị phân: bỏ
                else:
                    result.append(f)  # không thấy khối diff (ví dụ chỉ đổi quyền): coi cả tệp
            ordered = result
        return ChangeSet("git_head", head, ordered, truncated, None), None
    except _GitError as e:
        return None, e.reason


def _read_git_blob_bytes(root: Path, spec: str) -> bytes | None:
    rc, out = _git_raw(root, "show", spec, "--", ok_codes=(0, 128))
    return out if rc == 0 else None


def git_file_diff(
    root: Path,
    rel_path: str,
    *,
    mode: GitDiffMode = "head",
    base_ref: str | None = None,
) -> dict[str, Any]:
    """Đọc diff chi tiết một tệp an toàn (`unstaged`, `deleted`, `binary` có checkout filter).

    Không chạy checkout filter (`smudge`/`clean`/`process`) hoặc `textconv` từ `.git/config`,
    không theo symlink, và từ chối ref/đường dẫn không hợp lệ.
    """
    if mode not in ("head", "unstaged", "staged"):
        raise ValueError(f"Chế độ git diff không hợp lệ: {mode!r}")
    safe_ref = validate_git_ref(base_ref) if base_ref is not None else "HEAD"
    root_path = Path(root)
    norm_path = _validate_rel_path(root_path, rel_path)
    _ensure_git_repo(root_path)

    if mode in ("head", "staged"):
        _git(root_path, "rev-parse", "--verify", safe_ref, "--", disable_filters=False)
        before_bytes = _read_git_blob_bytes(root_path, f"{safe_ref}:./{norm_path}")
    else:
        idx_out = _git(
            root_path,
            "ls-files",
            "-z",
            "--",
            f":(literal){norm_path}",
            disable_filters=False,
        )
        in_index = norm_path in [p for p in idx_out.split("\0") if p]
        before_bytes = _read_git_blob_bytes(root_path, f":./{norm_path}") if in_index else None

    if mode == "staged":
        after_bytes = _read_git_blob_bytes(root_path, f":./{norm_path}")
    else:
        try:
            _, after_bytes = read_contained_bytes(root_path, norm_path)
        except FileNotFoundError:
            after_bytes = None

    if before_bytes is None and after_bytes is None:
        status = "unmodified"
    elif before_bytes is None:
        status = "A"
    elif after_bytes is None:
        status = "D"
    elif before_bytes == after_bytes:
        status = "unmodified"
    else:
        status = "M"

    diff_cmd = _build_diff_args(mode, safe_ref, name_status=False, unified=3, path_spec=f":(literal){norm_path}")

    raw_git_diff = _git(root_path, *diff_cmd) if (before_bytes is not None or mode == "staged") else ""
    git_says_binary = any(line.startswith("Binary files ") for line in raw_git_diff.splitlines())
    is_binary = git_says_binary or _is_binary_bytes(before_bytes) or _is_binary_bytes(after_bytes)

    before_sha256 = hashlib.sha256(before_bytes).hexdigest() if before_bytes is not None else None
    after_sha256 = hashlib.sha256(after_bytes).hexdigest() if after_bytes is not None else None

    before_text: str | None = None
    after_text: str | None = None
    hunks: list[dict[str, Any]] = []
    diff_text = ""

    if is_binary:
        if status != "unmodified":
            diff_text = f"Binary files {norm_path} differ"
    else:
        before_text = before_bytes.decode("utf-8", "replace") if before_bytes is not None else None
        after_text = after_bytes.decode("utf-8", "replace") if after_bytes is not None else None
        if status != "unmodified":
            old_lines = (before_text or "").splitlines(keepends=True)
            new_lines = (after_text or "").splitlines(keepends=True)
            diff_lines = list(
                difflib.unified_diff(
                    old_lines,
                    new_lines,
                    fromfile=f"a/{norm_path}" if before_bytes is not None else "/dev/null",
                    tofile=f"b/{norm_path}" if after_bytes is not None else "/dev/null",
                    n=3,
                )
            )
            diff_text = "".join(diff_lines)
            cur_hunk: dict[str, Any] | None = None
            for ln in diff_lines:
                if ln.startswith("@@"):
                    m = _HUNK.match(ln)
                    if m:
                        cur_hunk = {
                            "header": ln.rstrip("\r\n"),
                            "old_start": int(m.group(1)),
                            "old_count": int(m.group(2)) if m.group(2) is not None else 1,
                            "new_start": int(m.group(3)),
                            "new_count": int(m.group(4)) if m.group(4) is not None else 1,
                            "lines": [],
                        }
                        hunks.append(cur_hunk)
                elif cur_hunk is not None and not ln.startswith(("--- ", "+++ ")):
                    cur_hunk["lines"].append(ln.rstrip("\r\n"))

    return {
        "file": norm_path,
        "mode": mode,
        "status": status,
        "deleted": status == "D",
        "is_binary": is_binary,
        "filters_disabled": True,
        "before_sha256": before_sha256,
        "after_sha256": after_sha256,
        "before_bytes_len": len(before_bytes) if before_bytes is not None else None,
        "after_bytes_len": len(after_bytes) if after_bytes is not None else None,
        "before_text": before_text,
        "after_text": after_text,
        "hunks": hunks,
        "diff_text": diff_text,
    }


def _is_binary_or_unknown(path: str, diff: str) -> bool:
    headers = {f"diff --git {path} {path}", f"diff --git a/{path} b/{path}"}
    return any(line in headers for line in diff.splitlines())


def git_changes(
    root: Path,
    *,
    subdir: str | None = None,
    mode: GitDiffMode = "head",
    base_ref: str | None = None,
) -> ChangeSet | None:
    return git_changes_or_reason(root, subdir=subdir, mode=mode, base_ref=base_ref)[0]
