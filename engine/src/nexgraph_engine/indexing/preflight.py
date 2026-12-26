"""Quét nhanh trước lập chỉ mục (`preflight` — W1.4 / G009 A05): ước lượng LOC, thời gian, RAM và thư mục con.

Chạy hoàn toàn cục bộ không mở CSDL, tôn trọng đầy đủ 4 tầng lọc của `discovery.discover()`
(`.gitignore`, `.graphifyignore`, `.git/info/exclude`, `exclude`, symlink và `_is_sensitive`).
Mở rộng G009 (`A05`):
- Tách nhóm tệp nặng, tệp dòng dài, thư mục/tệp mã sinh (`generated`), lý do loại trừ.
- Ước lượng riêng 2 pha (cấu trúc vs ngữ nghĩa).
- Quy tắc cứng: `policy_exclude` (`SourcePolicy` / `last_exclude()`) và tệp nhạy cảm **luôn thắng**
  mọi `include_globs` do người dùng chọn; hỗ trợ khoá `ScopeSnapshot` bất biến tại lúc xác nhận.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path

import pathspec

from nexgraph_engine.indexing.index import scan as scan_module
from nexgraph_engine.indexing.index.discovery import (
    ALWAYS_SKIP_DIRS,
    BUNDLE_DIR_NAMES,
    DENSE_BYTES_PER_LINE,
    DENSE_HEAD_BYTES,
    GENERATED_SUFFIXES,
    MINIFIED_SUFFIXES,
    SKIP_DIRS,
    DiscoveredFile,
    _is_blocked_sensitive,
    discover,
    is_next_static,
)
from nexgraph_engine.indexing.index.scan import LARGE_FILE_COUNT

MAX_SUGGESTED_SUBDIRS = 10
# Đọc chính xác số dòng với dự án <= 1.000 tệp; dự án lớn hơn lấy mẫu hiệu chỉnh byte/dòng theo ngôn ngữ để < 300 ms.
EXACT_LOC_FILE_LIMIT = 1_000
SAMPLE_FILES_PER_LANG = 120
DEFAULT_BYTES_PER_LINE = 36.0
LOC_READ_CHUNK_BYTES = 64 * 1024

HEAVY_FILE_BYTES = 128 * 1024
LONG_LINE_THRESHOLD_BYTES = 400
AVG_LONG_LINE_THRESHOLD = 200.0
MAX_BUCKET_ITEMS = 20
MAX_AUDIT_DIR_ENTRIES = 200

GENERATED_DIR_NAMES = frozenset({
    "build", ".dart_tool", "dist", "out", "gen", "generated", "__generated__",
    "_next", "target", "deriveddata", ".nuxt", ".output",
})

# Trọng số chi phí phân tích tương đối theo ngôn ngữ (hiệu chỉnh từ benchmark thực tế NexGraph).
_LANG_COST_WEIGHT: dict[str, float] = {
    "typescript": 1.25,
    "javascript": 1.15,
    "dart": 1.10,
    "csharp": 1.20,
    "cpp": 1.35,
    "c": 1.15,
    "rust": 1.30,
    "java": 1.15,
    "kotlin": 1.15,
    "python": 1.00,
    "go": 1.00,
    "pascal": 0.80,
    "sql": 0.70,
    "markdown": 0.40,
    "text": 0.35,
    "json": 0.50,
    "yaml": 0.50,
}

# Hệ số hồi quy tuyến tính hiệu chỉnh cho NexGraph (macOS arm64 / Windows x64).
_BASE_SECONDS = 0.15
_SECONDS_PER_WEIGHTED_FILE = 0.0055
_SECONDS_PER_WEIGHTED_KLOC = 0.028
_BASE_RAM_MB = 95.0
_RAM_MB_PER_FILE = 0.14
_RAM_MB_PER_KLOC = 0.48
_MIN_RAM_MB = 64

# Hệ số ước lượng pha 2 (ngữ nghĩa / embedding / phân tích sâu).
_SEMANTIC_BASE_SECONDS = 0.08
_SEMANTIC_SECONDS_PER_CHUNK = 0.015
_SEMANTIC_BASE_RAM_MB = 180.0
_SEMANTIC_RAM_MB_PER_FILE = 0.08
_SEMANTIC_LINES_PER_CHUNK = 80
_NON_SEMANTIC_LANGS = frozenset({"image", "media", "external"})


@dataclass(frozen=True)
class LanguageBreakdown:
    language: str
    files: int
    loc: int
    bytes: int

    def to_dict(self) -> dict[str, int]:
        return {"files": self.files, "loc": self.loc, "bytes": self.bytes}


@dataclass(frozen=True)
class SubdirEstimate:
    path: str
    files: int
    loc: int
    estimated_seconds: float

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "files": self.files,
            "loc": self.loc,
            "estimated_seconds": self.estimated_seconds,
        }


@dataclass(frozen=True)
class HeavyFileEntry:
    path: str
    bytes: int
    loc: int
    language: str
    reason: str

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "bytes": self.bytes,
            "loc": self.loc,
            "language": self.language,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class LongLineFileEntry:
    path: str
    bytes: int
    max_line_bytes: int
    avg_bytes_per_line: float
    language: str
    reason: str

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "bytes": self.bytes,
            "max_line_bytes": self.max_line_bytes,
            "avg_bytes_per_line": self.avg_bytes_per_line,
            "language": self.language,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class GeneratedDirEntry:
    path: str
    files: int
    bytes: int
    reason: str

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "files": self.files,
            "bytes": self.bytes,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class PhaseCostEstimate:
    phase: str
    files: int
    loc: int
    estimated_seconds: float
    estimated_ram_mb: int
    extra: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        out: dict[str, object] = {
            "phase": self.phase,
            "files": self.files,
            "loc": self.loc,
            "estimated_seconds": self.estimated_seconds,
            "estimated_ram_mb": self.estimated_ram_mb,
        }
        if self.extra:
            out.update(self.extra)
        return out


@dataclass(frozen=True)
class ScopeSnapshot:
    digest: str
    subdir: str | None
    exclude: tuple[str, ...]
    policy_exclude: tuple[str, ...]
    include_globs: tuple[str, ...]
    include_docs: bool
    include_media: bool
    include_config: bool
    include_images: bool
    effective_files: int
    policy_enforced: bool = True

    def to_dict(self) -> dict[str, object]:
        return {
            "digest": self.digest,
            "subdir": self.subdir,
            "exclude": list(self.exclude),
            "policy_exclude": list(self.policy_exclude),
            "include_globs": list(self.include_globs),
            "include_docs": self.include_docs,
            "include_media": self.include_media,
            "include_config": self.include_config,
            "include_images": self.include_images,
            "effective_files": self.effective_files,
            "policy_enforced": self.policy_enforced,
        }


@dataclass(frozen=True)
class PreflightReport:
    total_files: int
    total_loc: int
    total_bytes: int
    estimated_seconds: float
    estimated_ram_mb: int
    suggested_subdirs: tuple[SubdirEstimate, ...]
    language_breakdown: dict[str, LanguageBreakdown]
    heavy_files: tuple[HeavyFileEntry, ...] = ()
    long_line_files: tuple[LongLineFileEntry, ...] = ()
    generated_dirs: tuple[GeneratedDirEntry, ...] = ()
    exclusion_reasons: dict[str, int] = field(default_factory=dict)
    excluded_samples: dict[str, tuple[str, ...]] = field(default_factory=dict)
    excluded_count: int = 0
    policy_enforced: bool = True
    phase_estimates: dict[str, PhaseCostEstimate] = field(default_factory=dict)
    scope_snapshot: ScopeSnapshot | None = None

    def to_dict(self) -> dict[str, object]:
        out: dict[str, object] = {
            "total_files": self.total_files,
            "total_loc": self.total_loc,
            "total_bytes": self.total_bytes,
            "estimated_seconds": self.estimated_seconds,
            "estimated_ram_mb": self.estimated_ram_mb,
            "suggested_subdirs": [s.to_dict() for s in self.suggested_subdirs],
            "language_breakdown": {lang: item.to_dict() for lang, item in self.language_breakdown.items()},
            "heavy_files": [h.to_dict() for h in self.heavy_files],
            "long_line_files": [item.to_dict() for item in self.long_line_files],
            "generated_dirs": [g.to_dict() for g in self.generated_dirs],
            "exclusion_reasons": dict(self.exclusion_reasons),
            "excluded_samples": {k: list(v) for k, v in self.excluded_samples.items()},
            "excluded_count": self.excluded_count,
            "policy_enforced": self.policy_enforced,
            "phase_estimates": {k: v.to_dict() for k, v in self.phase_estimates.items()},
        }
        if self.scope_snapshot is not None:
            out["scope_snapshot"] = self.scope_snapshot.to_dict()
        return out


def _is_case_insensitive_platform() -> bool:
    return os.name == "nt" or sys.platform == "darwin"


def _normalize_patterns(patterns: Iterable[str] | None, *, strip_negation: bool = False) -> list[str]:
    out: list[str] = []
    if not patterns:
        return out
    for raw in patterns:
        p = raw.strip()
        if not p or p.startswith("#"):
            continue
        if strip_negation and p.startswith("!"):
            # Include glob không được phép dùng `!` để lật lại chính sách loại trừ.
            continue
        out.append(p)
    return out


def _compile_spec(patterns: Iterable[str] | None, *, case_insensitive: bool, strip_negation: bool = False) -> pathspec.PathSpec | None:
    cleaned = _normalize_patterns(patterns, strip_negation=strip_negation)
    if not cleaned:
        return None
    if case_insensitive:
        cleaned = [line.lower() for line in cleaned]
    return pathspec.PathSpec.from_lines("gitignore", cleaned)


def _match_spec(spec: pathspec.PathSpec | None, rel_path: str, *, case_insensitive: bool) -> bool:
    if spec is None:
        return False
    target = rel_path.lower() if case_insensitive else rel_path
    parts = target.split("/")
    for end in range(1, len(parts) + 1):
        sub = "/".join(parts[:end]) + ("/" if end < len(parts) else "")
        if spec.match_file(sub):
            return True
    return spec.match_file(target)


def _match_include_globs(include_spec: pathspec.PathSpec | None, rel_path: str, *, case_insensitive: bool) -> bool:
    if include_spec is None:
        return True
    target = rel_path.lower() if case_insensitive else rel_path
    return include_spec.match_file(target)


def _count_file_lines(path: Path, size: int) -> int:
    """Đếm nhanh số dòng (UTF-8/ASCII newline) bằng đọc nhị phân theo khối."""
    if size <= 0:
        return 0
    try:
        lines = 0
        last_byte = b""
        with path.open("rb") as fh:
            while True:
                chunk = fh.read(LOC_READ_CHUNK_BYTES)
                if not chunk:
                    break
                lines += chunk.count(b"\n")
                last_byte = chunk[-1:]
        return lines + (1 if last_byte and last_byte != b"\n" else 0)
    except OSError:
        return max(1, round(size / DEFAULT_BYTES_PER_LINE))


def _inspect_line_lengths(path: Path, size: int) -> tuple[int, float]:
    """Đọc tối đa 64 KiB đầu tệp để đo độ dài dòng tối đa và trung bình byte/dòng."""
    if size <= 0:
        return 0, 0.0
    try:
        with path.open("rb") as fh:
            head = fh.read(DENSE_HEAD_BYTES)
    except OSError:
        return 0, 0.0
    if not head:
        return 0, 0.0
    parts = head.split(b"\n")
    max_len = max((len(line.rstrip(b"\r")) for line in parts), default=0)
    avg_len = len(head) / max(1, len(parts))
    return max_len, round(avg_len, 1)


def _effective_parallelism(file_count: int) -> float:
    if file_count < 200 or os.name == "nt":
        return 1.0
    cpus = os.cpu_count() or 1
    workers = min(max(1, cpus - 1), 8) if cpus > 2 else 1
    return float(min(workers, 4) ** 0.65)


def estimate_resources(
    file_count: int,
    total_loc: int,
    weighted_files: float,
    weighted_loc: float,
) -> tuple[float, int]:
    """Ước lượng `(estimated_seconds, estimated_ram_mb)` đã hiệu chỉnh theo quy mô và ngôn ngữ."""
    if file_count <= 0:
        return 0.0, _MIN_RAM_MB
    parallel = _effective_parallelism(file_count)
    cpu_seconds = weighted_files * _SECONDS_PER_WEIGHTED_FILE + (weighted_loc / 1000.0) * _SECONDS_PER_WEIGHTED_KLOC
    estimated_seconds = round(_BASE_SECONDS + cpu_seconds / parallel, 2)
    estimated_ram_mb = max(
        _MIN_RAM_MB,
        round(_BASE_RAM_MB + file_count * _RAM_MB_PER_FILE + (total_loc / 1000.0) * _RAM_MB_PER_KLOC),
    )
    return estimated_seconds, estimated_ram_mb


def estimate_semantic_phase(files: list[DiscoveredFile], locs: list[int]) -> PhaseCostEstimate:
    """Ước lượng chi phí riêng cho pha 2 (ngữ nghĩa / embedding / chunk)."""
    eligible_files = 0
    eligible_loc = 0
    estimated_chunks = 0
    for f, loc in zip(files, locs, strict=True):
        if f.oversized or f.language in _NON_SEMANTIC_LANGS:
            continue
        eligible_files += 1
        eligible_loc += loc
        if loc > 0:
            estimated_chunks += max(1, (loc + _SEMANTIC_LINES_PER_CHUNK - 1) // _SEMANTIC_LINES_PER_CHUNK)
    if eligible_files == 0:
        return PhaseCostEstimate(
            phase="semantic",
            files=0,
            loc=0,
            estimated_seconds=0.0,
            estimated_ram_mb=_MIN_RAM_MB,
            extra={"estimated_chunks": 0},
        )
    est_seconds = round(_SEMANTIC_BASE_SECONDS + estimated_chunks * _SEMANTIC_SECONDS_PER_CHUNK, 2)
    est_ram_mb = max(
        _MIN_RAM_MB,
        round(_SEMANTIC_BASE_RAM_MB + eligible_files * _SEMANTIC_RAM_MB_PER_FILE),
    )
    return PhaseCostEstimate(
        phase="semantic",
        files=eligible_files,
        loc=eligible_loc,
        estimated_seconds=est_seconds,
        estimated_ram_mb=est_ram_mb,
        extra={"estimated_chunks": estimated_chunks},
    )


def _estimate_loc_per_file(root: Path, files: list[DiscoveredFile]) -> list[int]:
    """Đếm chính xác cho dự án <= 1.000 tệp; dự án lớn lấy mẫu theo ngôn ngữ rồi ngoại suy theo byte."""
    if len(files) <= EXACT_LOC_FILE_LIMIT:
        return [0 if f.oversized else _count_file_lines(f.location(root), f.size) for f in files]

    lang_samples: dict[str, list[tuple[int, int]]] = defaultdict(list)  # lang -> [(bytes, lines)]
    exact_locs: dict[int, int] = {}
    for idx, f in enumerate(files):
        if f.oversized or f.size <= 0:
            exact_locs[idx] = 0
            continue
        samples = lang_samples[f.language]
        if len(samples) < SAMPLE_FILES_PER_LANG:
            lines = _count_file_lines(f.location(root), f.size)
            exact_locs[idx] = lines
            if lines > 0:
                samples.append((f.size, lines))

    bpl_by_lang: dict[str, float] = {}
    for lang, pairs in lang_samples.items():
        tot_b = sum(b for b, _ in pairs)
        tot_l = sum(l for _, l in pairs)
        bpl_by_lang[lang] = max(8.0, tot_b / tot_l) if tot_l > 0 else DEFAULT_BYTES_PER_LINE

    locs: list[int] = []
    for idx, f in enumerate(files):
        if idx in exact_locs:
            locs.append(exact_locs[idx])
        else:
            bpl = bpl_by_lang.get(f.language, DEFAULT_BYTES_PER_LINE)
            locs.append(max(1, round(f.size / bpl)))
    return locs


def _is_generated_dir_name(name: str, rel: str) -> bool:
    low = name.lower()
    if low in GENERATED_DIR_NAMES or low in SKIP_DIRS:
        return True
    if low.endswith((".gen", ".generated")):
        return True
    return is_next_static(rel + "/")


def _summarize_dir_entries(dir_path: Path) -> tuple[int, int]:
    count = 0
    total_bytes = 0
    stack = [dir_path]
    while stack and count < MAX_AUDIT_DIR_ENTRIES:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(Path(entry.path))
                    elif entry.is_file(follow_symlinks=False):
                        count += 1
                        with suppress(OSError):
                            total_bytes += entry.stat(follow_symlinks=False).st_size
                        if count >= MAX_AUDIT_DIR_ENTRIES:
                            break
        except OSError:
            continue
    return count, total_bytes


def _audit_dir_entry(
    entry: os.DirEntry[str],
    rel: str,
    *,
    subdir: str | None,
    policy_spec: pathspec.PathSpec | None,
    user_exclude_spec: pathspec.PathSpec | None,
    case_insensitive: bool,
    reason_counts: Counter[str],
    add_sample: Callable[[str, str], None],
    generated_dirs: list[GeneratedDirEntry],
    stack: list[tuple[Path, str]],
) -> None:
    if entry.name in ALWAYS_SKIP_DIRS:
        return
    if subdir is not None and not (
        rel == subdir or rel.startswith(subdir + "/") or subdir.startswith(rel + "/")
    ):
        return
    if _match_spec(policy_spec, rel + "/", case_insensitive=case_insensitive):
        reason_counts["policy"] += 1
        add_sample("policy", rel + "/")
        return
    if _match_spec(user_exclude_spec, rel + "/", case_insensitive=case_insensitive):
        reason_counts["user_exclude"] += 1
        add_sample("user_exclude", rel + "/")
        return
    if _is_generated_dir_name(entry.name, rel):
        f_cnt, f_bytes = _summarize_dir_entries(Path(entry.path))
        reason = "next_bundle" if entry.name.lower() == BUNDLE_DIR_NAMES[0] else "generated_dir"
        generated_dirs.append(GeneratedDirEntry(path=rel, files=f_cnt, bytes=f_bytes, reason=reason))
        reason_counts["generated"] += max(1, f_cnt)
        add_sample("generated", rel + "/")
        return
    if not entry.name.startswith("."):
        stack.append((Path(entry.path), rel))


def _audit_file_entry(
    entry: os.DirEntry[str],
    rel: str,
    rel_dir: str,
    *,
    subdir: str | None,
    policy_spec: pathspec.PathSpec | None,
    user_exclude_spec: pathspec.PathSpec | None,
    case_insensitive: bool,
    reason_counts: Counter[str],
    add_sample: Callable[[str, str], None],
) -> None:
    if subdir is not None and not (rel_dir == subdir or rel_dir.startswith(subdir + "/")):
        return
    if _match_spec(policy_spec, rel, case_insensitive=case_insensitive):
        reason_counts["policy"] += 1
        add_sample("policy", rel)
    elif _is_blocked_sensitive(rel, "text"):
        reason_counts["sensitive"] += 1
        add_sample("sensitive", rel)
    elif _match_spec(user_exclude_spec, rel, case_insensitive=case_insensitive):
        reason_counts["user_exclude"] += 1
        add_sample("user_exclude", rel)
    elif entry.name.endswith(GENERATED_SUFFIXES) or entry.name.lower().endswith(MINIFIED_SUFFIXES):
        reason_counts["generated"] += 1
        add_sample("generated", rel)


def _audit_excluded_and_generated(
    root: Path,
    *,
    subdir: str | None,
    policy_spec: pathspec.PathSpec | None,
    user_exclude_spec: pathspec.PathSpec | None,
    case_insensitive: bool,
    accepted_paths: set[str] | None = None,
) -> tuple[list[GeneratedDirEntry], dict[str, int], dict[str, tuple[str, ...]]]:
    """Rà nhanh thư mục sinh mã (`generated`) và các lý do loại trừ mà không đọc sâu `node_modules` lớn."""
    reason_counts: Counter[str] = Counter()
    samples: dict[str, list[str]] = defaultdict(list)
    generated_dirs: list[GeneratedDirEntry] = []

    def add_sample(reason: str, rel: str) -> None:
        if len(samples[reason]) < 10 and rel not in samples[reason]:
            samples[reason].append(rel)

    stack: list[tuple[Path, str]] = [(root, "")]
    while stack:
        directory, rel_dir = stack.pop()
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            is_junc = getattr(entry, "is_junction", None)
            if entry.is_symlink() or (callable(is_junc) and is_junc()) or "\\" in entry.name:
                continue
            rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                _audit_dir_entry(
                    entry, rel, subdir=subdir, policy_spec=policy_spec, user_exclude_spec=user_exclude_spec,
                    case_insensitive=case_insensitive, reason_counts=reason_counts, add_sample=add_sample,
                    generated_dirs=generated_dirs, stack=stack,
                )
            elif is_file:
                # Tệp đã qua `discover()` và vượt bộ lọc chính sách/nhạy cảm không cần kiểm lại `_is_blocked_sensitive`.
                if accepted_paths is not None and rel in accepted_paths:
                    continue
                _audit_file_entry(
                    entry, rel, rel_dir, subdir=subdir, policy_spec=policy_spec, user_exclude_spec=user_exclude_spec,
                    case_insensitive=case_insensitive, reason_counts=reason_counts, add_sample=add_sample,
                )

    generated_dirs.sort(key=lambda g: (-g.files, -g.bytes, g.path))
    return (
        generated_dirs[:MAX_BUCKET_ITEMS],
        dict(reason_counts),
        {k: tuple(v) for k, v in samples.items()},
    )


def freeze_scope_snapshot(
    root: Path,
    *,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    policy_exclude: list[str] | None = None,
    include_globs: list[str] | None = None,
    include_docs: bool = False,
    include_media: bool = False,
    include_config: bool = False,
    include_images: bool = False,
    discovered: list[DiscoveredFile] | None = None,
) -> ScopeSnapshot:
    """Tạo snapshot phạm vi bất biến tại thời điểm xác nhận `index:start`."""
    report = run_preflight(
        root,
        subdir=subdir,
        exclude=exclude,
        policy_exclude=policy_exclude,
        include_globs=include_globs,
        include_docs=include_docs,
        include_media=include_media,
        include_config=include_config,
        include_images=include_images,
        discovered=discovered,
    )
    assert report.scope_snapshot is not None
    return report.scope_snapshot


def _apply_policy_and_includes(
    base_files: list[DiscoveredFile],
    *,
    policy_spec: pathspec.PathSpec | None,
    user_exclude_spec: pathspec.PathSpec | None,
    include_spec: pathspec.PathSpec | None,
    case_insensitive: bool,
    reason_counts: Counter[str],
    sample_paths: dict[str, list[str]],
) -> list[DiscoveredFile]:
    def _record_excl(reason: str, rel: str) -> None:
        reason_counts[reason] += 1
        if len(sample_paths[reason]) < 10 and rel not in sample_paths[reason]:
            sample_paths[reason].append(rel)

    policy_filtered: list[DiscoveredFile] = []
    for f in base_files:
        if _match_spec(policy_spec, f.rel_path, case_insensitive=case_insensitive):
            _record_excl("policy", f.rel_path)
        elif _is_blocked_sensitive(f.rel_path, f.language):
            _record_excl("sensitive", f.rel_path)
        elif _match_spec(user_exclude_spec, f.rel_path, case_insensitive=case_insensitive):
            _record_excl("user_exclude", f.rel_path)
        else:
            policy_filtered.append(f)

    if include_spec is None:
        return policy_filtered
    kept: list[DiscoveredFile] = []
    for f in policy_filtered:
        if _match_include_globs(include_spec, f.rel_path, case_insensitive=case_insensitive):
            kept.append(f)
        else:
            _record_excl("include_filter", f.rel_path)
    return kept


def _merge_disk_exclusion_stats(
    root: Path,
    *,
    subdir: str | None,
    policy_spec: pathspec.PathSpec | None,
    user_exclude_spec: pathspec.PathSpec | None,
    case_insensitive: bool,
    skip_stats: dict[str, int],
    reason_counts: Counter[str],
    sample_paths: dict[str, list[str]],
    accepted_paths: set[str] | None = None,
) -> list[GeneratedDirEntry]:
    generated_dirs, disk_reasons, disk_samples = _audit_excluded_and_generated(
        root,
        subdir=subdir,
        policy_spec=policy_spec,
        user_exclude_spec=user_exclude_spec,
        case_insensitive=case_insensitive,
        accepted_paths=accepted_paths,
    )
    for k, cnt in disk_reasons.items():
        if k in ("policy", "user_exclude") and reason_counts[k] > 0:
            reason_counts[k] = max(reason_counts[k], cnt)
        else:
            reason_counts[k] += cnt
    for k, vals in disk_samples.items():
        for v in vals:
            if len(sample_paths[k]) < 10 and v not in sample_paths[k]:
                sample_paths[k].append(v)
    if skip_stats.get("sensitive", 0) > reason_counts["sensitive"]:
        reason_counts["sensitive"] = skip_stats["sensitive"]
    if skip_stats.get("bundle", 0) + skip_stats.get("dense", 0) > 0:
        reason_counts["generated"] += skip_stats.get("bundle", 0) + skip_stats.get("dense", 0)
    return generated_dirs


def run_preflight(
    root: Path,
    *,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    include_docs: bool = False,
    include_media: bool = False,
    include_config: bool = False,
    include_images: bool = False,
    discovered: list[DiscoveredFile] | None = None,
    include_globs: list[str] | None = None,
    policy_exclude: list[str] | None = None,
) -> PreflightReport:
    """Chạy quét nhanh preflight cho `root` (có thể tái dùng danh sách `discovered` từ `scan_project`).

    Quy tắc cứng: `policy_exclude` (SourcePolicy / `last_exclude()`) và bộ lọc nhạy cảm của `discover()`
    **luôn thắng** `include_globs` do người dùng chọn.
    """
    root = Path(root)
    case_insensitive = _is_case_insensitive_platform()
    norm_policy = _normalize_patterns(policy_exclude)
    norm_exclude = _normalize_patterns(exclude)
    norm_include = _normalize_patterns(include_globs, strip_negation=True)

    policy_spec = _compile_spec(norm_policy, case_insensitive=case_insensitive)
    user_exclude_spec = _compile_spec(norm_exclude, case_insensitive=case_insensitive)
    include_spec = _compile_spec(norm_include, case_insensitive=case_insensitive, strip_negation=True)

    skip_stats: dict[str, int] = {}
    base_files = list(discovered) if discovered is not None else list(
        discover(
            root,
            subdir=subdir,
            exclude=[*norm_policy, *norm_exclude] or None,
            include_docs=include_docs,
            include_media=include_media,
            include_config=include_config,
            include_images=include_images,
            skip_stats=skip_stats,
        )
    )

    reason_counts: Counter[str] = Counter()
    sample_paths: dict[str, list[str]] = defaultdict(list)
    files = _apply_policy_and_includes(
        base_files,
        policy_spec=policy_spec,
        user_exclude_spec=user_exclude_spec,
        include_spec=include_spec,
        case_insensitive=case_insensitive,
        reason_counts=reason_counts,
        sample_paths=sample_paths,
    )
    locs = _estimate_loc_per_file(root, files)

    lang_files: Counter[str] = Counter()
    lang_loc: Counter[str] = Counter()
    lang_bytes: Counter[str] = Counter()
    dir_files: Counter[str] = Counter()
    dir_loc: Counter[str] = Counter()
    dir_wfiles: defaultdict[str, float] = defaultdict(float)
    dir_wloc: defaultdict[str, float] = defaultdict(float)
    heavy_candidates: list[HeavyFileEntry] = []
    long_line_candidates: list[LongLineFileEntry] = []

    total_loc = 0
    total_bytes = 0
    weighted_files = 0.0
    weighted_loc = 0.0

    for idx, (f, loc) in enumerate(zip(files, locs, strict=True)):
        w = _LANG_COST_WEIGHT.get(f.language, 1.0)
        total_loc += loc
        total_bytes += f.size
        weighted_files += w
        weighted_loc += loc * w
        lang_files[f.language] += 1
        lang_loc[f.language] += loc
        lang_bytes[f.language] += f.size

        if f.oversized:
            reason_counts["oversized"] += 1
            if len(sample_paths["oversized"]) < 10:
                sample_paths["oversized"].append(f.rel_path)
            heavy_candidates.append(HeavyFileEntry(path=f.rel_path, bytes=f.size, loc=loc, language=f.language, reason="oversized"))
        elif f.size >= HEAVY_FILE_BYTES:
            heavy_candidates.append(HeavyFileEntry(path=f.rel_path, bytes=f.size, loc=loc, language=f.language, reason="large_file"))

        if not f.oversized and f.size > 0 and (len(files) <= EXACT_LOC_FILE_LIMIT or idx < SAMPLE_FILES_PER_LANG):
            max_line_b, avg_line_b = _inspect_line_lengths(f.location(root), f.size)
            if max_line_b >= LONG_LINE_THRESHOLD_BYTES or (avg_line_b >= AVG_LONG_LINE_THRESHOLD and f.size >= DENSE_HEAD_BYTES // 4):
                reason = "dense_line" if avg_line_b >= DENSE_BYTES_PER_LINE else "long_line"
                long_line_candidates.append(
                    LongLineFileEntry(path=f.rel_path, bytes=f.size, max_line_bytes=max_line_b,
                                      avg_bytes_per_line=avg_line_b, language=f.language, reason=reason)
                )

        parts = f.rel_path.split("/")
        for d in ([parts[0]] if len(parts) >= 2 else []) + ([f"{parts[0]}/{parts[1]}"] if len(parts) >= 3 else []):
            dir_files[d] += 1
            dir_loc[d] += loc
            dir_wfiles[d] += w
            dir_wloc[d] += loc * w

    est_seconds, est_ram_mb = estimate_resources(len(files), total_loc, weighted_files, weighted_loc)
    generated_dirs = _merge_disk_exclusion_stats(
        root,
        subdir=subdir,
        policy_spec=policy_spec,
        user_exclude_spec=user_exclude_spec,
        case_insensitive=case_insensitive,
        skip_stats=skip_stats,
        reason_counts=reason_counts,
        sample_paths=sample_paths,
        accepted_paths={f.rel_path for f in files},
    )
    heavy_candidates.sort(key=lambda h: (-h.bytes, h.path))
    long_line_candidates.sort(key=lambda item: (-item.max_line_bytes, -item.bytes, item.path))

    dir_candidates = list(dir_files.items())
    if len(files) > LARGE_FILE_COUNT:
        manageable = [(d, cnt) for d, cnt in dir_candidates if cnt <= LARGE_FILE_COUNT]
        if manageable:
            dir_candidates = manageable
    dir_candidates.sort(key=lambda kv: (-kv[1], -dir_loc[kv[0]], kv[0]))

    suggested = tuple(
        SubdirEstimate(path=d, files=cnt, loc=dir_loc[d], estimated_seconds=estimate_resources(cnt, dir_loc[d], dir_wfiles[d], dir_wloc[d])[0])
        for d, cnt in dir_candidates[:MAX_SUGGESTED_SUBDIRS]
    )
    breakdown = {
        lang: LanguageBreakdown(language=lang, files=lang_files[lang], loc=lang_loc[lang], bytes=lang_bytes[lang])
        for lang in sorted(lang_files, key=lambda lg: (-lang_files[lg], lg))
    }
    snapshot_digest = hashlib.sha256(
        json.dumps(
            {
                "subdir": subdir, "exclude": norm_exclude, "policy_exclude": norm_policy,
                "include_globs": norm_include, "include_docs": include_docs,
                "include_media": include_media, "include_config": include_config,
                "include_images": include_images, "files": [f.rel_path for f in files],
            },
            ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()
    scope_snapshot = ScopeSnapshot(
        digest=snapshot_digest, subdir=subdir, exclude=tuple(norm_exclude), policy_exclude=tuple(norm_policy),
        include_globs=tuple(norm_include), include_docs=include_docs, include_media=include_media,
        include_config=include_config, include_images=include_images, effective_files=len(files), policy_enforced=True,
    )
    clean_reasons = {k: int(v) for k, v in sorted(reason_counts.items()) if v > 0}
    return PreflightReport(
        total_files=len(files), total_loc=total_loc, total_bytes=total_bytes,
        estimated_seconds=est_seconds, estimated_ram_mb=est_ram_mb,
        suggested_subdirs=suggested, language_breakdown=breakdown,
        heavy_files=tuple(heavy_candidates[:MAX_BUCKET_ITEMS]),
        long_line_files=tuple(long_line_candidates[:MAX_BUCKET_ITEMS]),
        generated_dirs=tuple(generated_dirs),
        exclusion_reasons=clean_reasons,
        excluded_samples={k: tuple(v) for k, v in sorted(sample_paths.items()) if k in clean_reasons},
        excluded_count=sum(clean_reasons.values()), policy_enforced=True,
        phase_estimates={
            "structural": PhaseCostEstimate(phase="structural", files=len(files), loc=total_loc, estimated_seconds=est_seconds, estimated_ram_mb=est_ram_mb),
            "semantic": estimate_semantic_phase(files, locs),
        },
        scope_snapshot=scope_snapshot,
    )


def scan_project(
    root: Path,
    *,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    policy_exclude: list[str] | None = None,
    include_globs: list[str] | None = None,
    include_docs: bool = False,
    include_media: bool = False,
    include_config: bool = False,
    include_images: bool = False,
) -> dict[str, object]:
    """Quét thử dự án (tương thích hoàn toàn `/scan` + dữ liệu preflight A05), không tạo job hay ghi cấu hình."""
    root = Path(root)
    case_insensitive = _is_case_insensitive_platform()
    norm_policy = _normalize_patterns(policy_exclude)
    norm_exclude = _normalize_patterns(exclude)
    norm_include = _normalize_patterns(include_globs, strip_negation=True)

    unreadable: list[str] = []
    skip_stats: dict[str, int] = {}
    base_discovered = list(
        discover(
            root,
            subdir=subdir,
            exclude=[*norm_policy, *norm_exclude] or None,
            include_docs=include_docs,
            include_media=include_media,
            include_config=include_config,
            include_images=include_images,
            unreadable=unreadable,
            skip_stats=skip_stats,
        )
    )
    preflight = run_preflight(
        root,
        subdir=subdir,
        exclude=norm_exclude or None,
        policy_exclude=norm_policy or None,
        include_globs=norm_include or None,
        include_docs=include_docs,
        include_media=include_media,
        include_config=include_config,
        include_images=include_images,
        discovered=base_discovered,
    )

    include_spec = _compile_spec(norm_include, case_insensitive=case_insensitive, strip_negation=True)
    effective = [
        f for f in base_discovered
        if _match_include_globs(include_spec, f.rel_path, case_insensitive=case_insensitive)
    ]
    langs: Counter[str] = Counter()
    dirs: Counter[str] = Counter()
    for f in effective:
        langs[f.language] += 1
        parts = f.rel_path.split("/")
        if len(parts) >= 2:
            dirs[parts[0]] += 1
        if len(parts) >= 3:
            dirs[f"{parts[0]}/{parts[1]}"] += 1
    top = sorted(dirs.items(), key=lambda kv: (-kv[1], kv[0]))[:scan_module.MAX_TOP_DIRS]
    return {
        "files": len(effective),
        "by_language": dict(langs),
        "large": len(effective) > LARGE_FILE_COUNT,
        "threshold": LARGE_FILE_COUNT,
        "top_dirs": [{"path": p, "files": n} for p, n in top],
        "unreadable_paths": unreadable,
        "unreadable_count": len(unreadable),
        "preflight": preflight.to_dict(),
    }
