"""Dựng khối kiến trúc và mũi tên tổng hợp (spec §5.7). Khối tính khi truy vấn từ cây thư mục; cộng đồng chỉ dùng
khi một thư mục có quá nhiều tệp rời. Mũi tên chỉ từ cạnh IMPORTS/CALLS thật giữa hai tệp.
"""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path

from nexgraph_engine.core.ids import membership_signature
from nexgraph_engine.indexing.graphify_import.mapping import EXTERNAL_FILE, EXTERNAL_LABEL

MAX_BLOCKS = 12
KEEP = MAX_BLOCKS - 1          # số mục giữ lại khi phải gộp phần còn lại vào một khối `group`
MANY_LOOSE_FILES = 8           # từ ngần này tệp rời trở lên (và quá nhiều mục) thì chia theo cộng đồng
LINK_TYPES = ("IMPORTS", "CALLS")
_MANIFEST_NAMES = frozenset({"package.json", "pyproject.toml", "pubspec.yaml"})
_TOML_NAME_RE = re.compile(r'(?m)^\s*name\s*=\s*["\']([^"\']+)["\']')
_YAML_NAME_RE = re.compile(r"(?m)^\s*name\s*:\s*([A-Za-z0-9_.\-/]+)")


class UnknownBlock(KeyError):
    """Id khối không dựng lại được."""


@dataclass(frozen=True)
class Block:
    id: str
    label: str
    kind: str          # directory | community | file | group
    size: int          # số tệp
    symbols: int       # số nút ký hiệu trong các tệp đó (không tính nút tệp)
    drillable: bool


@dataclass(frozen=True)
class Link:
    source: str
    target: str
    count: int
    types: dict[str, int]


@dataclass(frozen=True)
class ArchView:
    parent: tuple[str, str] | None
    blocks: list[Block]
    links: list[Link]
    commit_sha: str | None = None


@dataclass
class _Item:
    id: str
    label: str
    kind: str
    files: list[str] = field(default_factory=list)


def synced_community_names(conn: sqlite3.Connection, comm_files: dict[int, list[str]] | None = None) -> dict[int, str]:
    """Đọc tên cộng đồng đồng bộ giữa `khoi_kien_truc` và nhãn AI/người dùng trong `nhan_cum` ([MIN-P2a])."""
    names: dict[int, str] = {r[0]: r[1] for r in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc")}
    if not names:
        return names
    by_id: dict[str, tuple[str, str, int]] = {}
    by_sig: dict[str, tuple[str, str, int]] = {}
    try:
        rows = conn.execute(
            "SELECT cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc FROM nhan_cum"
            " ORDER BY nguon = 'nguoi_dung' DESC, tao_luc DESC"
        ).fetchall()
    except sqlite3.OperationalError:
        return names
    for cid_s, ten, sig, nguon, ts in rows:
        if cid_s not in by_id:
            by_id[cid_s] = (ten, nguon, ts)
        if sig not in by_sig:
            by_sig[sig] = (ten, nguon, ts)

    if comm_files is None:
        comm_files = defaultdict(list)
        for path, k in conn.execute(
            "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut = 'file' AND n.ma_khoi IS NOT NULL ORDER BY 1"
        ):
            comm_files[k].append(path)

    for cid in list(names):
        files = comm_files.get(cid, [])
        if files:
            sig = membership_signature(sorted(files))
            if sig in by_sig:
                names[cid] = by_sig[sig][0]
                continue
        if str(cid) in by_id:
            names[cid] = by_id[str(cid)][0]
    return names


def _read_package_label(root: Path | None, pkg_dir: str) -> str | None:
    if root is None:
        return None
    base = root / pkg_dir
    pkg_json = base / "package.json"
    if pkg_json.is_file():
        try:
            name = json.loads(pkg_json.read_text(encoding="utf-8")).get("name")
            if isinstance(name, str) and name.strip():
                return name.strip()
        except (OSError, ValueError):
            pass
    pyproject = base / "pyproject.toml"
    if pyproject.is_file():
        try:
            m = _TOML_NAME_RE.search(pyproject.read_text(encoding="utf-8", errors="replace"))
            if m:
                return m.group(1).strip()
        except OSError:
            pass
    pubspec = base / "pubspec.yaml"
    if pubspec.is_file():
        try:
            m = _YAML_NAME_RE.search(pubspec.read_text(encoding="utf-8", errors="replace"))
            if m:
                return m.group(1).strip()
        except OSError:
            pass
    return None


def detect_package_roots(files: list[str], root: Path | None = None) -> dict[str, str]:
    """Phát hiện ranh giới gói thật (`package.json`, `pyproject.toml`, `pubspec.yaml`, NestJS `*.module.ts`).

    Trả ánh xạ `dir_rel -> display_label` cho các gói con (bỏ qua thư mục gốc `""` để không sập toàn repo về 1 khối).
    """
    candidates: set[str] = set()
    # 1. Tệp manifest/module đã được lập chỉ mục trong `tep`
    for f in files:
        base = posixpath.basename(f)
        parent = posixpath.dirname(f)
        if not parent:
            continue
        if base in _MANIFEST_NAMES or base.endswith(".module.ts"):
            candidates.add(parent)
    # 2. Khi có `root` trên đĩa, kiểm tra nhanh các thư mục xuất hiện trong cây `files` (độ sâu <= 3)
    if root is not None:
        checked_dirs: set[str] = set()
        for f in files:
            d = posixpath.dirname(f)
            while d and d not in checked_dirs:
                checked_dirs.add(d)
                if d.count("/") <= 2:
                    dir_path = root / d
                    if any((dir_path / m).is_file() for m in _MANIFEST_NAMES):
                        candidates.add(d)
                d = posixpath.dirname(d)

    if len(candidates) < 2:
        return {}
    # Giữ ranh giới ngoài cùng (không lồng package con vào package cha trừ khi cùng cấp)
    sorted_cands = sorted(candidates, key=lambda d: (d.count("/"), d))
    roots: dict[str, str] = {}
    for d in sorted_cands:
        if any(d.startswith(existing + "/") for existing in roots):
            continue
        label = _read_package_label(root, d) or d.rsplit("/", 1)[-1]
        roots[d] = label
    return roots if len(roots) >= 2 else {}


class _Ctx:
    def __init__(self, conn: sqlite3.Connection, *, root: Path | None = None) -> None:
        self.conn = conn
        self.root = root
        self.files = [r[0] for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY 1")]
        self.file_set = set(self.files)
        self.symbols: Counter[str] = Counter(dict(conn.execute(
            "SELECT t.duong_dan_tuong_doi, count(*) FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut <> 'file' GROUP BY 1").fetchall()))
        self.comm_files: dict[int, list[str]] = defaultdict(list)
        self.comm_of: dict[str, int] = {}
        for path, k in conn.execute(
                "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.loai_nut = 'file' AND n.ma_khoi IS NOT NULL ORDER BY 1"):
            self.comm_files[k].append(path)
            self.comm_of[path] = k
        self.comm_name = synced_community_names(conn, self.comm_files)


def file_label(path: str) -> str:
    """Nhãn của một khối tệp; tệp tổng hợp của nút ngoài dự án mang tên dễ đọc."""
    return EXTERNAL_LABEL if path == EXTERNAL_FILE else posixpath.basename(path)


def _partition(ctx: _Ctx, files: list[str], base: str) -> list[_Item]:
    """Quy tắc 1–4 của kế hoạch: nhóm theo thư mục con, thu gọn chuỗi một thư mục, chia tệp rời theo cộng đồng."""
    while True:
        dirs: dict[str, list[str]] = defaultdict(list)
        loose: list[str] = []
        for f in files:
            rest = f[len(base) + 1:] if base else f
            seg, sep, _ = rest.partition("/")
            (dirs[seg] if sep else loose).append(f)
        if not loose and len(dirs) == 1:
            seg = next(iter(dirs))
            base = f"{base}/{seg}" if base else seg
            continue
        break
    items = [_Item(f"dir:{base}/{s}" if base else f"dir:{s}", s, "directory", fs) for s, fs in dirs.items()]
    loose_items = [_Item(f"file:{f}", file_label(f), "file", [f]) for f in loose]
    if len(items) + len(loose_items) > MAX_BLOCKS and len(loose) >= MANY_LOOSE_FILES and ctx.comm_files:
        loose_set = set(loose)
        pure = sorted(k for k in {ctx.comm_of[f] for f in loose if f in ctx.comm_of}
                      if set(ctx.comm_files[k]) <= loose_set)  # chỉ cộng đồng nằm trọn trong các tệp rời này
        in_comm = {f for k in pure for f in ctx.comm_files[k]}
        loose_items = [i for i in loose_items if i.files[0] not in in_comm]
        items += [_Item(f"com:{k}", ctx.comm_name[k], "community", list(ctx.comm_files[k])) for k in pure]
    items += loose_items
    return sorted(items, key=lambda i: (-len(i.files), i.label))


def _full_items(ctx: _Ctx, parent: str | None) -> list[_Item]:
    """Danh sách mục (đã sắp xếp, chưa gộp `group`) của màn có khối cha `parent`."""
    if not parent:
        if ctx.root is not None:
            pkg_roots = detect_package_roots(ctx.files, ctx.root)
            if pkg_roots:
                pkg_buckets: dict[str, list[str]] = defaultdict(list)
                leftover: list[str] = []
                for f in ctx.files:
                    matched = next((p for p in pkg_roots if f.startswith(p + "/")), None)
                    if matched is not None:
                        pkg_buckets[matched].append(f)
                    else:
                        leftover.append(f)
                items = [
                    _Item(f"dir:{p}", pkg_roots[p], "package", fs)
                    for p, fs in pkg_buckets.items()
                    if fs
                ]
                if leftover:
                    existing_ids = {i.id for i in items}
                    for extra in _partition(ctx, leftover, ""):
                        if extra.id not in existing_ids:
                            items.append(extra)
                if len(items) >= 2:
                    return sorted(items, key=lambda i: (-len(i.files), i.label))
        return _partition(ctx, ctx.files, "")
    kind, _, rest = parent.partition(":")
    if kind == "dir":
        files = [f for f in ctx.files if f.startswith(rest + "/")] if rest else []
        if not files:
            raise UnknownBlock(parent)
        return _partition(ctx, files, rest)
    if kind == "com":
        try:
            files = ctx.comm_files[int(rest)]
        except (ValueError, KeyError):
            raise UnknownBlock(parent) from None
        dirs = sorted({posixpath.dirname(f) for f in files})
        return _partition(ctx, list(files), posixpath.commonpath(dirs) if dirs else "")
    if kind == "more":
        items = _full_items(ctx, rest or None)
        if len(items) <= MAX_BLOCKS:
            raise UnknownBlock(parent)
        return items[KEEP:]
    raise UnknownBlock(parent)


def _shown(items: list[_Item], parent: str | None) -> list[_Item]:
    if len(items) <= MAX_BLOCKS:
        return items
    rest = items[KEEP:]
    group = _Item(f"more:{parent or ''}", f"Khác ({len(rest)} mục)", "group", [f for i in rest for f in i.files])
    return [*items[:KEEP], group]


def _label(ctx: _Ctx, parent: str) -> str:
    kind, _, rest = parent.partition(":")
    if kind == "dir":
        return rest.rsplit("/", 1)[-1]
    if kind == "com":
        return ctx.comm_name[int(rest)]
    return f"Khác ({len(_full_items(ctx, parent))} mục)"


def files_of_block(conn: sqlite3.Connection, block_id: str) -> list[str]:
    ctx = _Ctx(conn)
    kind, _, rest = block_id.partition(":")
    if kind == "file":
        if rest in ctx.file_set:
            return [rest]
        raise UnknownBlock(block_id)
    if kind == "dir":
        files = [f for f in ctx.files if f.startswith(rest + "/")] if rest else []
    elif kind == "com":
        try:
            files = list(ctx.comm_files[int(rest)])
        except (ValueError, KeyError):
            files = []
    elif kind == "more":
        files = [f for i in _full_items(ctx, block_id) for f in i.files]
    else:
        files = []
    if not files:
        raise UnknownBlock(block_id)
    return files


def file_pair_counts(conn: sqlite3.Connection) -> Iterator[tuple[str, str, str, int]]:
    """(tệp nguồn, tệp đích, loại cạnh, số lượng) cho cạnh IMPORTS/CALLS giữa hai tệp khác nhau."""
    yield from conn.execute(
        "SELECT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.loai_canh, count(*)"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
        f" WHERE c.loai_canh IN ({','.join('?' * len(LINK_TYPES))}) AND ns.ma_tep <> nd.ma_tep GROUP BY 1, 2, 3",
        LINK_TYPES)


def build_view(
    conn: sqlite3.Connection,
    parent: str | None = None,
    *,
    root: Path | None = None,
    commit_sha: str | None = None,
) -> ArchView:
    ctx = _Ctx(conn, root=root)
    parent = parent or None
    if parent and parent.startswith("file:"):
        raise UnknownBlock(parent)
    items = _shown(_full_items(ctx, parent), parent)
    scope = set(ctx.files) if parent is None else set(files_of_block(conn, parent))
    block_of = {f: i.id for i in items for f in i.files}
    blocks = [Block(i.id, i.label, i.kind, len(i.files), sum(ctx.symbols[f] for f in i.files), i.kind != "file")
              for i in items]
    agg: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for a, b, t, n in file_pair_counts(conn):
        if a in scope and b in scope:
            src, dst = block_of.get(a), block_of.get(b)
            if src and dst and src != dst:
                agg[(src, dst)][t] += n
    links = [Link(s, d, sum(c.values()), dict(sorted(c.items()))) for (s, d), c in agg.items()]
    links.sort(key=lambda l: (-l.count, l.source, l.target))
    return ArchView((parent, _label(ctx, parent)) if parent else None, blocks, links, commit_sha=commit_sha)
