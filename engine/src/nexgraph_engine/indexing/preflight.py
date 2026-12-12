"""Quét nhanh trước lập chỉ mục (`preflight` — W1.4): ước lượng LOC, thời gian, RAM và thư mục con.

Chạy hoàn toàn cục bộ không mở CSDL, tôn trọng đầy đủ 4 tầng lọc của `discovery.discover()`
(`.gitignore`, `.graphifyignore`, `.git/info/exclude`, `exclude`, symlink và `_is_sensitive`).
Hệ số dự báo được hiệu chỉnh theo số đo thực tế E5 của NexGraph trên các kho mẫu (nhỏ → tầng L).
"""
from __future__ import annotations

import os
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.indexing.index.discovery import DiscoveredFile, discover
from nexgraph_engine.indexing.index.scan import LARGE_FILE_COUNT

MAX_SUGGESTED_SUBDIRS = 10
# Đọc chính xác số dòng với dự án <= 1.000 tệp; dự án lớn hơn lấy mẫu hiệu chỉnh byte/dòng theo ngôn ngữ để < 300 ms.
EXACT_LOC_FILE_LIMIT = 1_000
SAMPLE_FILES_PER_LANG = 120
DEFAULT_BYTES_PER_LINE = 36.0
LOC_READ_CHUNK_BYTES = 64 * 1024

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
class PreflightReport:
    total_files: int
    total_loc: int
    total_bytes: int
    estimated_seconds: float
    estimated_ram_mb: int
    suggested_subdirs: tuple[SubdirEstimate, ...]
    language_breakdown: dict[str, LanguageBreakdown]

    def to_dict(self) -> dict[str, object]:
        return {
            "total_files": self.total_files,
            "total_loc": self.total_loc,
            "total_bytes": self.total_bytes,
            "estimated_seconds": self.estimated_seconds,
            "estimated_ram_mb": self.estimated_ram_mb,
            "suggested_subdirs": [s.to_dict() for s in self.suggested_subdirs],
            "language_breakdown": {lang: item.to_dict() for lang, item in self.language_breakdown.items()},
        }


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
) -> PreflightReport:
    """Chạy quét nhanh preflight cho `root` (có thể tái dùng danh sách `discovered` từ `scan_project`)."""
    root = Path(root)
    files = list(discovered) if discovered is not None else list(
        discover(
            root,
            subdir=subdir,
            exclude=exclude,
            include_docs=include_docs,
            include_media=include_media,
            include_config=include_config,
            include_images=include_images,
        )
    )
    locs = _estimate_loc_per_file(root, files)

    lang_files: Counter[str] = Counter()
    lang_loc: Counter[str] = Counter()
    lang_bytes: Counter[str] = Counter()

    dir_files: Counter[str] = Counter()
    dir_loc: Counter[str] = Counter()
    dir_wfiles: defaultdict[str, float] = defaultdict(float)
    dir_wloc: defaultdict[str, float] = defaultdict(float)

    total_loc = 0
    total_bytes = 0
    weighted_files = 0.0
    weighted_loc = 0.0

    for f, loc in zip(files, locs, strict=True):
        w = _LANG_COST_WEIGHT.get(f.language, 1.0)
        total_loc += loc
        total_bytes += f.size
        weighted_files += w
        weighted_loc += loc * w

        lang_files[f.language] += 1
        lang_loc[f.language] += loc
        lang_bytes[f.language] += f.size

        parts = f.rel_path.split("/")
        buckets: list[str] = []
        if len(parts) >= 2:
            buckets.append(parts[0])
        if len(parts) >= 3:
            buckets.append(f"{parts[0]}/{parts[1]}")
        for d in buckets:
            dir_files[d] += 1
            dir_loc[d] += loc
            dir_wfiles[d] += w
            dir_wloc[d] += loc * w

    est_seconds, est_ram_mb = estimate_resources(len(files), total_loc, weighted_files, weighted_loc)

    # Gợi ý thư mục con: khi dự án vượt ngưỡng lớn, ưu tiên thư mục con nằm gọn dưới ngưỡng để người dùng mở nhanh.
    is_large = len(files) > LARGE_FILE_COUNT
    dir_candidates = list(dir_files.items())
    if is_large:
        manageable = [(d, cnt) for d, cnt in dir_candidates if cnt <= LARGE_FILE_COUNT]
        if manageable:
            dir_candidates = manageable
    dir_candidates.sort(key=lambda kv: (-kv[1], -dir_loc[kv[0]], kv[0]))

    suggested: list[SubdirEstimate] = []
    for d, cnt in dir_candidates[:MAX_SUGGESTED_SUBDIRS]:
        sub_sec, _ = estimate_resources(cnt, dir_loc[d], dir_wfiles[d], dir_wloc[d])
        suggested.append(SubdirEstimate(path=d, files=cnt, loc=dir_loc[d], estimated_seconds=sub_sec))

    breakdown = {
        lang: LanguageBreakdown(
            language=lang,
            files=lang_files[lang],
            loc=lang_loc[lang],
            bytes=lang_bytes[lang],
        )
        for lang in sorted(lang_files, key=lambda lg: (-lang_files[lg], lg))
    }

    return PreflightReport(
        total_files=len(files),
        total_loc=total_loc,
        total_bytes=total_bytes,
        estimated_seconds=est_seconds,
        estimated_ram_mb=est_ram_mb,
        suggested_subdirs=tuple(suggested),
        language_breakdown=breakdown,
    )
