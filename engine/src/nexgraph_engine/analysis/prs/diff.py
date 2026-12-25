"""Đọc unified diff của `gh pr diff` thành ChangeSet để dùng lại `impact/analyze` mà không checkout nhánh.

Đồ thị cục bộ là bản của nhánh gốc, nên khoảng dòng lấy theo **phía cũ** của hunk (giống review của bản cloud:
"so thay đổi của PR với nhánh mặc định đã index").
"""
from __future__ import annotations

import codecs
import hashlib
import re
from collections.abc import Iterable
from dataclasses import dataclass, field

from nexgraph_engine.analysis.changes.model import MAX_FILES, ChangeSet, FileChange

_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$")


def compute_hunk_digest(
    file_path: str,
    old_start: int,
    old_lines: int,
    new_start: int,
    new_lines: int,
    raw_lines: Iterable[str],
) -> str:
    """Tính SHA-256 hex 64 ký tự tất định cho một hunk unified diff."""
    norm_path = file_path.strip().replace("\\", "/")
    norm_body = "\n".join(line.rstrip("\r") for line in raw_lines)
    payload = f"{norm_path}\n@@ -{old_start},{old_lines} +{new_start},{new_lines} @@\n{norm_body}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class DiffHunk:
    file_path: str
    old_path: str | None
    status: str                  # M | A | D | R
    hunk_index: int
    old_start: int
    old_lines: int
    new_start: int
    new_lines: int
    header: str
    context_label: str
    raw_lines: tuple[str, ...]
    added_lines: tuple[str, ...]
    removed_lines: tuple[str, ...]
    hunk_digest: str


@dataclass
class DiffFile:
    path: str                      # đường dẫn mới (đường dẫn cũ nếu tệp bị xoá)
    status: str = "M"              # M | A | D | R
    old_path: str | None = None    # chỉ có khi R
    old_ranges: list[tuple[int, int]] = field(default_factory=list)
    removed: dict[int, str] = field(default_factory=dict)  # dòng phía cũ -> nội dung dòng bị bỏ
    added: list[str] = field(default_factory=list)
    binary: bool = False
    hunks: list[DiffHunk] = field(default_factory=list)


def _unquote(p: str) -> str:
    """Tên tệp git đặt trong ngoặc kép, byte ngoài ASCII viết dạng \\ooo (core.quotepath)."""
    try:
        return codecs.escape_decode(p[1:-1].encode("utf-8"))[0].decode("utf-8", "replace")
    except ValueError:
        return p[1:-1]


def _strip(p: str, prefix: str) -> str | None:
    p = p.split("\t", 1)[0].strip()
    if len(p) >= 2 and p[0] == p[-1] == '"':
        p = _unquote(p)
    if p == "/dev/null":
        return None
    return p[len(prefix):] if p.startswith(prefix) else p


def _maybe_unquote(p: str) -> str:
    return _unquote(p) if len(p) >= 2 and p[0] == p[-1] == '"' else p


def _header_path(rest: str) -> str | None:
    """`a/P b/P` -> P (dùng khi khối không có dòng ---/+++, ví dụ tệp nhị phân hay chỉ đổi quyền)."""
    n = (len(rest) - 1) // 2
    if rest.startswith("a/") and rest[n + 1:] == "b/" + rest[2:n]:
        return rest[2:n]
    return None


_RawHunk = tuple[int, int, int, int, str, str, list[str], list[str], list[str]]


def _build_file_hunks(cur: DiffFile, raw_hunks: list[_RawHunk]) -> list[DiffHunk]:
    return [
        DiffHunk(
            file_path=cur.path,
            old_path=cur.old_path,
            status=cur.status,
            hunk_index=idx,
            old_start=os_,
            old_lines=ol_,
            new_start=ns_,
            new_lines=nl_,
            header=hdr,
            context_label=ctx,
            raw_lines=tuple(r_lines),
            added_lines=tuple(a_lines),
            removed_lines=tuple(d_lines),
            hunk_digest=compute_hunk_digest(cur.path, os_, ol_, ns_, nl_, r_lines),
        )
        for idx, (os_, ol_, ns_, nl_, hdr, ctx, r_lines, a_lines, d_lines) in enumerate(raw_hunks)
    ]


def _consume_hunk_line(
    line: str,
    cur: DiffFile,
    cur_hunk: _RawHunk | None,
    old: int,
    old_left: int,
    new_left: int,
) -> tuple[int, int, int]:
    if cur_hunk is not None:
        cur_hunk[6].append(line)
    if line.startswith("-"):
        cur.removed[old] = line[1:]
        if cur_hunk is not None:
            cur_hunk[8].append(line[1:])
        return old + 1, old_left - 1, new_left
    if line.startswith("+"):
        cur.added.append(line[1:])
        if cur_hunk is not None:
            cur_hunk[7].append(line[1:])
        return old, old_left, new_left - 1
    if not line.startswith("\\"):
        return old + 1, old_left - 1, new_left - 1
    return old, old_left, new_left


def _apply_meta_line(
    line: str,
    cur: DiffFile,
    rename_from: str | None,
    rename_to: str | None,
    minus: str | None,
    plus: str | None,
) -> tuple[str | None, str | None, str | None, str | None]:
    if line.startswith("new file mode"):
        cur.status = "A"
    elif line.startswith("deleted file mode"):
        cur.status = "D"
    elif line.startswith("rename from "):
        cur.status, rename_from = "R", _maybe_unquote(line[len("rename from "):])
    elif line.startswith("rename to "):
        rename_to = _maybe_unquote(line[len("rename to "):])
    elif line.startswith("--- "):
        minus = _strip(line[4:], "a/")
    elif line.startswith("+++ "):
        plus = _strip(line[4:], "b/")
    elif line.startswith("Binary files "):
        cur.binary = True
    return rename_from, rename_to, minus, plus


def parse_unified_diff(text: str) -> list[DiffFile]:
    files: list[DiffFile] = []
    cur: DiffFile | None = None
    old = old_left = new_left = 0
    rename_from = rename_to = minus = plus = None
    header = None
    raw_hunks: list[_RawHunk] = []
    cur_hunk: _RawHunk | None = None

    def finish() -> None:
        nonlocal raw_hunks, cur_hunk
        if cur_hunk is not None:
            raw_hunks.append(cur_hunk)
            cur_hunk = None
        if cur is not None:
            path = rename_to or plus or minus or rename_from or header
            if path is not None:
                cur.path = path
                if cur.status == "R":
                    cur.old_path = rename_from or minus
                cur.hunks = _build_file_hunks(cur, raw_hunks)
                files.append(cur)
        raw_hunks = []

    for line in text.split("\n"):  # không dùng splitlines: \u2028, \x0c trong dòng mã làm lệch số dòng hunk
        if line.startswith("diff --git "):
            finish()
            cur, old_left, new_left = DiffFile(path=""), 0, 0
            rename_from = rename_to = minus = plus = None
            header = _header_path(line[len("diff --git "):])
            continue
        if cur is None:
            continue
        if old_left > 0 or new_left > 0:  # đếm theo số dòng của hunk: dòng bị bỏ "-- x" không bị nhầm là "--- "
            old, old_left, new_left = _consume_hunk_line(line, cur, cur_hunk, old, old_left, new_left)
            continue
        if cur_hunk is not None and line.startswith("\\"):
            cur_hunk[6].append(line)
            continue
        m = _HUNK.match(line)
        if m:
            if cur_hunk is not None:
                raw_hunks.append(cur_hunk)
            old = int(m.group(1))
            count = int(m.group(2)) if m.group(2) is not None else 1
            new_start = int(m.group(3))
            new_count = int(m.group(4)) if m.group(4) is not None else 1
            old_left, new_left = count, new_count
            cur.old_ranges.append((old, old + count - 1) if count > 0 else (max(old, 1), old + 1))
            cur_hunk = (old, count, new_start, new_count, line, m.group(5).strip(), [], [], [])
            continue
        rename_from, rename_to, minus, plus = _apply_meta_line(line, cur, rename_from, rename_to, minus, plus)
    finish()
    return files


def parse_diff_hunks(text: str) -> list[DiffHunk]:
    """Trả danh sách phẳng các `DiffHunk` từ chuỗi unified diff."""
    out: list[DiffHunk] = []
    for f in parse_unified_diff(text):
        out.extend(f.hunks)
    return out


def to_changeset(files: list[DiffFile], max_files: int = MAX_FILES) -> ChangeSet:
    """Tệp sửa: khoảng dòng phía cũ; tệp xoá/đổi tên: cả tệp theo đường dẫn cũ (nút còn trong đồ thị nhánh gốc);
    tệp mới: chưa có nút nào nên bỏ."""
    out: list[FileChange] = []
    for f in files:
        if f.status == "A" or (f.status == "M" and not f.old_ranges):  # tệp mới, nhị phân, chỉ đổi quyền
            continue
        if f.status == "M":
            out.append(FileChange(f.path, "M", None, list(f.old_ranges)))
        else:
            out.append(FileChange(f.old_path or f.path, "M", None, None))
    out.sort(key=lambda c: c.path)
    return ChangeSet("git_head", None, out[:max_files], len(out) > max_files, None)
