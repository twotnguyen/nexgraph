"""Dựng khối kiến trúc và mũi tên tổng hợp (spec §5.7). Khối tính khi truy vấn từ cây thư mục; cộng đồng chỉ dùng
khi một thư mục có quá nhiều tệp rời. Mũi tên chỉ từ cạnh IMPORTS/CALLS thật giữa hai tệp.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import posixpath
import re
import sqlite3
from collections import Counter, OrderedDict, defaultdict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.core.ids import membership_signature
from nexgraph_engine.indexing.graphify_import.mapping import EXTERNAL_FILE, EXTERNAL_LABEL

MAX_BLOCKS = 12
KEEP = MAX_BLOCKS - 1          # số mục giữ lại khi phải gộp phần còn lại vào một khối `group`
MANY_LOOSE_FILES = 8           # từ ngần này tệp rời trở lên (và quá nhiều mục) thì chia theo cộng đồng
LINK_TYPES = ("IMPORTS", "CALLS")
UNGROUPED_BLOCK_ID = "ungrouped:overview"
ARCH_VIEWS = frozenset({"blocks", "folder", "logic", "capability", "swimlane", "c4", "atlas"})
_MANIFEST_NAMES = frozenset({
    "package.json", "pyproject.toml", "pubspec.yaml",
    "Cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts",
})
_TOML_NAME_RE = re.compile(r'(?m)^\s*name\s*=\s*["\']([^"\']+)["\']')
_YAML_NAME_RE = re.compile(r"(?m)^\s*name\s*:\s*([A-Za-z0-9_.\-/]+)")
_GO_MOD_RE = re.compile(r"(?m)^\s*module\s+(\S+)")
_ROLE_TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9_]+")

# Quy tắc miền năng lực dùng chung cho Engine và UI (`CapabilityLens.tsx`), bảo đảm 1 bộ luật thống nhất (B01).
CAPABILITY_RULES: tuple[tuple[str, str, str, re.Pattern[str]], ...] = (
    ("cap:auth", "Xác thực (Auth)", "Authentication & Access",
     re.compile(r"\b(auth|login|oauth|jwt|session|token|guard|permission|role|account)\b", re.IGNORECASE)),
    ("cap:payment", "Thanh toán (Payment)", "Billing & Payments",
     re.compile(r"\b(pay|payment|billing|invoice|checkout|stripe|wallet|order|cart)\b", re.IGNORECASE)),
    ("cap:upload", "Tải lên & Tệp (Upload)", "Upload & Storage",
     re.compile(r"\b(upload|media|storage|file|asset|image|video|s3|blob|attachment)\b", re.IGNORECASE)),
    ("cap:search", "Tìm kiếm (Search)", "Search & Indexing",
     re.compile(r"\b(search|query|index|filter|suggest|fts|rank)\b", re.IGNORECASE)),
    ("cap:notify", "Thông báo (Notify)", "Notifications & Async",
     re.compile(r"\b(notif|mail|email|sms|push|webhook|event|queue|worker)\b", re.IGNORECASE)),
    ("cap:data", "Dữ liệu & CSDL (Data)", "Data & Persistence",
     re.compile(r"\b(db|database|repo|repository|store|schema|model|entity|prisma|sql|migration)\b", re.IGNORECASE)),
)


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
    cargo = base / "Cargo.toml"
    if cargo.is_file():
        try:
            m = _TOML_NAME_RE.search(cargo.read_text(encoding="utf-8", errors="replace"))
            if m:
                return m.group(1).strip()
        except OSError:
            pass
    gomod = base / "go.mod"
    if gomod.is_file():
        try:
            m = _GO_MOD_RE.search(gomod.read_text(encoding="utf-8", errors="replace"))
            if m:
                return m.group(1).strip().rsplit("/", 1)[-1]
        except OSError:
            pass
    return None


def detect_package_roots(files: list[str], root: Path | None = None) -> dict[str, str]:
    """Phát hiện ranh giới gói thật (`package.json`, `pyproject.toml`, `pubspec.yaml`, `Cargo.toml`, `go.mod`, `*.csproj`, NestJS `*.module.ts`).

    Trả ánh xạ `dir_rel -> display_label` cho các gói con (bỏ qua thư mục gốc `""` để không sập toàn repo về 1 khối).
    """
    candidates: set[str] = set()
    # 1. Tệp manifest/module đã được lập chỉ mục trong `tep`
    for f in files:
        base = posixpath.basename(f)
        parent = posixpath.dirname(f)
        if not parent:
            continue
        if base in _MANIFEST_NAMES or base.endswith((".module.ts", ".csproj")):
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


@dataclass(frozen=True)
class _SnapshotCache:
    files: tuple[str, ...]
    file_set: frozenset[str]
    symbols: Counter[str]
    comm_files: dict[int, list[str]]
    comm_of: dict[str, int]
    comm_name: dict[int, str]
    file_pairs: tuple[tuple[str, str, str, int], ...]
    parent_index: dict[str, dict[str, str | int | None]]


_SNAPSHOT_CACHE_MAX = 8
_SNAPSHOT_CACHE: OrderedDict[str, tuple[tuple[int, int, int, int, int, str], _SnapshotCache]] = OrderedDict()
_PROJECTION_PREFIX_RE = re.compile(r"^(?:cap|layer|swimlane|logic|c4):[^:]+::")


def canonical_block_id(raw_id: str) -> str:
    """Chuẩn hoá ID khối/nút giữa các phép chiếu (Logic, Capability, Folder, Swimlane, C4).

    Một dịch vụ dùng chung giữa nhiều nhóm luôn giữ đúng 1 ID chuẩn, không nhân bản theo tiền tố nhóm.
    """
    cleaned = _PROJECTION_PREFIX_RE.sub("", (raw_id or "").strip()).replace("\\", "/")
    if "::child::" in cleaned:
        cleaned = cleaned.rsplit("::child::", 1)[-1]
    return cleaned


def canonical_node_id(raw_id: str) -> str:
    """Chuẩn hoá node_id về dạng canonical bất biến."""
    return canonical_block_id(raw_id)


def _snapshot_cache_key(conn: sqlite3.Connection) -> str | None:
    try:
        rows = conn.execute("PRAGMA database_list").fetchall()
        for row in rows:
            if len(row) >= 3 and row[1] == "main" and row[2]:
                db_path = str(row[2])
                if db_path != ":memory:":
                    return f"file:{os.path.normcase(str(Path(db_path).resolve()))}"
    except sqlite3.Error:
        return None
    return None


def _snapshot_version(conn: sqlite3.Connection) -> tuple[int, int, int, int, int, str] | None:
    total_changes = int(getattr(conn, "total_changes", 0))
    try:
        row = conn.execute("PRAGMA data_version").fetchone()
        data_ver = int(row[0]) if row else 0
        counts = conn.execute(
            "SELECT (SELECT count(*) FROM tep), (SELECT count(*) FROM canh),"
            " (SELECT coalesce(max(ma_lan), 0) FROM lan_lap_chi_muc)"
        ).fetchone()
        tep_cnt, canh_cnt, latest_run_id = (
            (int(counts[0]), int(counts[1]), int(counts[2])) if counts else (0, 0, 0)
        )
        proj_row = conn.execute("SELECT ma_du_an FROM du_an LIMIT 1").fetchone()
        project_id = str(proj_row[0]) if proj_row and proj_row[0] is not None else ""
    except sqlite3.Error:
        return None
    return (total_changes, data_ver, tep_cnt, canh_cnt, latest_run_id, project_id)


def _build_parent_index(
    files: tuple[str, ...],
    comm_of: dict[str, int],
) -> dict[str, dict[str, str | int | None]]:
    """Dựng bảng chỉ mục cha (`dir`, `top_dir`, `community`) cho mọi tệp trong snapshot."""
    index: dict[str, dict[str, str | int | None]] = {}
    for f in files:
        parent_dir = posixpath.dirname(f)
        top_dir = f.partition("/")[0] if "/" in f else ""
        index[f] = {
            "dir": f"dir:{parent_dir}" if parent_dir else None,
            "top_dir": f"dir:{top_dir}" if top_dir else None,
            "community": comm_of.get(f),
        }
    return index


def get_snapshot_cache(conn: sqlite3.Connection) -> _SnapshotCache:
    """Lấy (hoặc dựng một lần) snapshot cache cho `conn`, tự vô hiệu hoá khi CSDL đổi."""
    key = _snapshot_cache_key(conn)
    ver = _snapshot_version(conn) if key is not None else None
    if key is not None and ver is not None:
        cached = _SNAPSHOT_CACHE.get(key)
        if cached is not None and cached[0] == ver:
            _SNAPSHOT_CACHE.move_to_end(key)
            return cached[1]

    files = tuple(
        r[0]
        for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY 1")
        if r[0] == EXTERNAL_FILE or "://" not in str(r[0])
    )
    file_set = frozenset(files)
    symbols: Counter[str] = Counter(dict(conn.execute(
        "SELECT t.duong_dan_tuong_doi, count(*) FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut <> 'file' GROUP BY 1"
    ).fetchall()))
    comm_files: dict[int, list[str]] = defaultdict(list)
    comm_of: dict[str, int] = {}
    for path, k in conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = 'file' AND n.ma_khoi IS NOT NULL ORDER BY 1"
    ):
        comm_files[k].append(path)
        comm_of[path] = k
    comm_name = synced_community_names(conn, comm_files)
    file_pairs = tuple(
        (str(r[0]), str(r[1]), str(r[2]), int(r[3]))
        for r in conn.execute(
            "SELECT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.loai_canh, count(*)"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
            f" WHERE c.loai_canh IN ({','.join('?' * len(LINK_TYPES))}) AND ns.ma_tep <> nd.ma_tep GROUP BY 1, 2, 3",
            LINK_TYPES,
        )
    )
    snap = _SnapshotCache(
        files=files,
        file_set=file_set,
        symbols=symbols,
        comm_files=dict(comm_files),
        comm_of=comm_of,
        comm_name=comm_name,
        file_pairs=file_pairs,
        parent_index=_build_parent_index(files, comm_of),
    )
    if key is not None and ver is not None:
        _SNAPSHOT_CACHE[key] = (ver, snap)
        _SNAPSHOT_CACHE.move_to_end(key)
        while len(_SNAPSHOT_CACHE) > _SNAPSHOT_CACHE_MAX:
            _SNAPSHOT_CACHE.popitem(last=False)
    return snap


def snapshot_parent_index(conn: sqlite3.Connection) -> dict[str, dict[str, str | int | None]]:
    """Trả bảng chỉ mục cha đã cache theo snapshot để đổi lens không quét lại mảng cạnh."""
    return get_snapshot_cache(conn).parent_index


class _Ctx:
    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        root: Path | None = None,
        keep_file: Callable[[str], bool] | None = None,
    ) -> None:
        self.conn = conn
        self.root = root
        snap = get_snapshot_cache(conn)
        self.snap = snap
        if keep_file is None:
            self.files = list(snap.files)
            self.file_set = set(snap.file_set)
            self.symbols = snap.symbols
            self.comm_files = snap.comm_files
            self.comm_of = snap.comm_of
            self.comm_name = snap.comm_name
        else:
            self.files = [f for f in snap.files if f == EXTERNAL_FILE or keep_file(f)]
            self.file_set = set(self.files)
            self.symbols = Counter({f: n for f, n in snap.symbols.items() if f in self.file_set})
            self.comm_files = {}
            self.comm_of = {}
            for cid, paths in snap.comm_files.items():
                allowed = [p for p in paths if p in self.file_set]
                if allowed and len(allowed) == len(paths):
                    self.comm_files[cid] = allowed
                    for p in allowed:
                        self.comm_of[p] = cid
            self.comm_name = {cid: name for cid, name in snap.comm_name.items() if cid in self.comm_files}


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


def _files_of_block_ctx(ctx: _Ctx, block_id: str) -> list[str]:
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


def files_of_block(conn: sqlite3.Connection, block_id: str) -> list[str]:
    return _files_of_block_ctx(_Ctx(conn), block_id)


def file_pair_counts(conn: sqlite3.Connection) -> Iterator[tuple[str, str, str, int]]:
    """(tệp nguồn, tệp đích, loại cạnh, số lượng) cho cạnh IMPORTS/CALLS giữa hai tệp khác nhau."""
    yield from get_snapshot_cache(conn).file_pairs


def compute_edge_set_hash(links: Iterator[Link] | list[Link] | list[dict]) -> str:
    """Tính mã băm tất định cho tập cạnh để kiểm tra bất biến qua các lần đổi layout/lens."""
    normalized: list[tuple[str, str, tuple[tuple[str, int], ...]]] = []
    for item in links:
        if isinstance(item, Link):
            src, dst, types = item.source, item.target, item.types
        else:
            src = str(item.get("from") or item.get("source") or "")
            dst = str(item.get("to") or item.get("target") or "")
            raw_types = item.get("types") or {}
            types = {str(k): int(v) for k, v in raw_types.items()} if isinstance(raw_types, dict) else {}
        normalized.append((canonical_block_id(src), canonical_block_id(dst), tuple(sorted(types.items()))))
    normalized.sort()
    payload = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _build_view_with_ctx(
    ctx: _Ctx,
    parent: str | None = None,
    *,
    commit_sha: str | None = None,
) -> ArchView:
    parent = parent or None
    if parent and parent.startswith("file:"):
        raise UnknownBlock(parent)
    items = _shown(_full_items(ctx, parent), parent)
    scope = ctx.file_set if parent is None else set(_files_of_block_ctx(ctx, parent))
    block_of = {f: i.id for i in items for f in i.files}
    blocks = [Block(i.id, i.label, i.kind, len(i.files), sum(ctx.symbols[f] for f in i.files), i.kind != "file")
              for i in items]
    agg: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for a, b, t, n in ctx.snap.file_pairs:
        if a in scope and b in scope:
            src, dst = block_of.get(a), block_of.get(b)
            if src and dst and src != dst:
                agg[(src, dst)][t] += n
    links = [Link(s, d, sum(c.values()), dict(sorted(c.items()))) for (s, d), c in agg.items()]
    links.sort(key=lambda l: (-l.count, l.source, l.target))
    return ArchView((parent, _label(ctx, parent)) if parent else None, blocks, links, commit_sha=commit_sha)


def build_view(
    conn: sqlite3.Connection,
    parent: str | None = None,
    *,
    root: Path | None = None,
    commit_sha: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> ArchView:
    ctx = _Ctx(conn, root=root, keep_file=keep_file)
    return _build_view_with_ctx(ctx, parent, commit_sha=commit_sha)


def _block_matches_file(block_id: str, file_path: str | None) -> bool:
    if not file_path:
        return False
    norm = file_path.replace("\\", "/")
    if block_id.startswith("file:"):
        return norm == block_id[5:]
    if block_id.startswith("dir:"):
        d = block_id[4:].rstrip("/")
        return norm == d or norm.startswith(f"{d}/")
    return False


def _load_flows_for_cap(conn: sqlite3.Connection, file_set: set[str]) -> list[dict]:
    try:
        rows = conn.execute(
            "SELECT l.ma_luong, l.ten, l.mo_ta_vao, n.nhan, t.duong_dan_tuong_doi"
            " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao"
            " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " ORDER BY l.diem DESC, l.ten, l.ma_luong LIMIT 30"
        ).fetchall()
    except sqlite3.Error:
        return []
    out: list[dict] = []
    for fid, name, detail, entry_label, entry_file in rows:
        if entry_file and entry_file not in file_set:
            continue
        out.append({
            "id": int(fid),
            "name": str(name or ""),
            "detail": str(detail or ""),
            "entry_label": str(entry_label or ""),
            "entry_file": str(entry_file) if entry_file else None,
        })
    return out


def _match_domain_capabilities(
    blocks: list[Block],
    flows: list[dict],
    adjacency: dict[str, set[str]],
    locale: str,
) -> list[dict]:
    groups: list[dict] = []
    for rule_id, label_vi, label_en, pattern in CAPABILITY_RULES:
        seeds: set[str] = {
            canonical_block_id(b.id)
            for b in blocks
            if pattern.search(f"{canonical_block_id(b.id)} {b.label}")
        }
        matched_flows: list[int] = []
        for f in flows:
            hay = f"{f['name']} {f['detail']} {f['entry_label']} {f['entry_file'] or ''}"
            if not pattern.search(hay):
                continue
            matched_flows.append(f["id"])
            for b in blocks:
                if _block_matches_file(b.id, f["entry_file"]):
                    seeds.add(canonical_block_id(b.id))
        if not seeds:
            continue
        expanded = set(seeds)
        for s in seeds:
            expanded |= adjacency.get(s, set())
        groups.append({
            "id": rule_id,
            "label": label_en if locale == "en" else label_vi,
            "block_ids": sorted(expanded),
            "flow_ids": matched_flows,
        })
    return groups


def _append_flow_capabilities(
    groups: list[dict],
    blocks: list[Block],
    flows: list[dict],
    adjacency: dict[str, set[str]],
) -> None:
    used_flows = {fid for g in groups for fid in g["flow_ids"]}
    for f in flows:
        if len(groups) >= 8:
            break
        if f["id"] in used_flows:
            continue
        seed = next((canonical_block_id(b.id) for b in blocks if _block_matches_file(b.id, f["entry_file"])), None)
        if not seed:
            continue
        expanded = {seed} | adjacency.get(seed, set())
        if len(expanded) < 2:
            continue
        groups.append({
            "id": f"flow:{f['id']}",
            "label": f["name"],
            "block_ids": sorted(expanded),
            "flow_ids": [f["id"]],
        })


def build_capability_projection(
    conn: sqlite3.Connection,
    *,
    parent: str | None = None,
    root: Path | None = None,
    keep_file: Callable[[str], bool] | None = None,
    locale: str = "vi",
) -> dict:
    """Chiếu kiến trúc theo năng lực dùng chung một bộ luật với `CapabilityLens.tsx`.

    Dịch vụ dùng chung giữa >= 2 nhóm giữ đúng 1 `canonical_id`, và mọi khối chưa xếp nhóm được
    gom vào `ungrouped_overview` để không bị rơi khỏi danh sách.
    """
    ctx = _Ctx(conn, root=root, keep_file=keep_file)
    view = _build_view_with_ctx(ctx, parent)
    blocks = view.blocks
    if not blocks:
        return {
            "groups": [],
            "shared_services": [],
            "ungrouped_overview": {
                "id": UNGROUPED_BLOCK_ID,
                "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
                "block_ids": [],
                "files": [],
                "file_count": 0,
                "reason": "No blocks available" if locale == "en" else "Chưa có khối kiến trúc nào.",
            },
        }

    block_map = {canonical_block_id(b.id): b for b in blocks}
    adjacency: dict[str, set[str]] = defaultdict(set)
    for l in view.links:
        s, t = canonical_block_id(l.source), canonical_block_id(l.target)
        adjacency[s].add(t)
        adjacency[t].add(s)

    flows = _load_flows_for_cap(conn, ctx.file_set)
    groups = _match_domain_capabilities(blocks, flows, adjacency, locale)
    _append_flow_capabilities(groups, blocks, flows, adjacency)

    membership_freq: Counter[str] = Counter()
    member_groups: dict[str, list[str]] = defaultdict(list)
    for g in groups:
        for bid in g["block_ids"]:
            membership_freq[bid] += 1
            member_groups[bid].append(g["id"])

    assigned_ids = set(membership_freq)
    ungrouped_ids = [canonical_block_id(b.id) for b in blocks if canonical_block_id(b.id) not in assigned_ids]
    ungrouped_files: list[str] = []
    for bid in ungrouped_ids:
        with contextlib.suppress(UnknownBlock):
            ungrouped_files.extend(_files_of_block_ctx(ctx, bid))
    ungrouped_files = sorted(set(ungrouped_files))

    shared_services = [
        {
            "node_id": bid,
            "canonical_id": bid,
            "label": block_map[bid].label if bid in block_map else bid,
            "groups": member_groups[bid],
        }
        for bid in sorted(membership_freq)
        if membership_freq[bid] >= 2
    ]

    return {
        "groups": groups,
        "shared_services": shared_services,
        "ungrouped_overview": {
            "id": UNGROUPED_BLOCK_ID,
            "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
            "block_ids": ungrouped_ids,
            "files": ungrouped_files,
            "file_count": len(ungrouped_files),
            "reason": (
                "Blocks not matched by capability rules or flows; kept visible so ungrouped nodes remain discoverable."
                if locale == "en"
                else "Các khối chưa khớp quy tắc năng lực hoặc luồng; vẫn giữ hiển thị để không bỏ sót nút."
            ),
        },
    }


def _lane_role_for_block(block: Block) -> str:
    raw = f"{block.id} {block.label}".lower()
    tokens = {t for seg in _ROLE_TOKEN_SPLIT_RE.split(raw) if seg for t in (seg, *seg.split("_")) if t}
    if tokens & {"test", "tests", "spec", "specs", "__tests__"}:
        return "tests"
    if tokens & {"screen", "screens", "page", "pages", "view", "views", "widget", "widgets", "ui", "component", "components", "controller", "controllers", "route", "routes", "router", "routers", "api"}:
        return "presentation"
    if tokens & {"service", "services", "usecase", "usecases", "application", "handler", "handlers", "workflow", "workflows", "auth"}:
        return "application"
    if tokens & {"domain", "entity", "entities", "model", "models", "core", "schema", "schemas"}:
        return "domain"
    if tokens & {"repo", "repos", "repository", "repositories", "store", "stores", "db", "database", "databases", "sql", "migration", "migrations", "storage"}:
        return "data"
    if tokens & {"infra", "infrastructure", "adapter", "adapters", "config", "configs", "queue", "worker", "workers", "client", "clients"}:
        return "infrastructure"
    return "ungrouped"


def _focus_to_canonical(focus: str) -> str:
    raw = canonical_block_id(focus)
    if raw.endswith("#file"):
        return f"file:{raw[:-5]}"
    if raw.endswith("#directory"):
        return f"dir:{raw[:-10]}"
    if "::" in raw:
        return f"file:{raw.split('::', 1)[0]}"
    return raw


def _ancestors_for_parent(parent: str | None) -> list[dict[str, str | None]]:
    crumbs: list[dict[str, str | None]] = [{"id": None, "label": "Dự án"}]
    if not parent:
        return crumbs
    kind, _, rest = parent.partition(":")
    if kind == "dir" and rest:
        parts = [p for p in rest.split("/") if p]
        acc = ""
        for p in parts:
            acc = f"{acc}/{p}" if acc else p
            crumbs.append({"id": f"dir:{acc}", "label": p})
    else:
        crumbs.append({"id": parent, "label": rest or parent})
    return crumbs


def build_architecture_projection(
    conn: sqlite3.Connection,
    *,
    view: str = "blocks",
    parent: str | None = None,
    focus: str | None = None,
    root: Path | None = None,
    commit_sha: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    locale: str = "vi",
) -> dict:
    """Chiếu kiến trúc hợp nhất (blocks / folder / logic / capability / swimlane / c4) cho UI & MCP (B01, B03).

    Giữ nguyên 1 tập ID canonical cho mọi phép chiếu, bảo toàn `ungrouped_overview`, cache bảng
    chỉ mục cha theo snapshot và báo rõ lý do khi `focus` không có mặt trong góc nhìn mới.
    """
    if view not in ARCH_VIEWS:
        raise ValueError(f"Góc nhìn kiến trúc không hợp lệ: {view}")
    ctx = _Ctx(conn, root=root, keep_file=keep_file)
    arch_view = _build_view_with_ctx(ctx, parent, commit_sha=commit_sha)
    blocks_json: list[dict[str, Any]] = [
        {
            "id": b.id,
            "canonical_id": canonical_block_id(b.id),
            "label": b.label,
            "kind": b.kind,
            "size": b.size,
            "symbols": b.symbols,
            "drillable": b.drillable,
        }
        for b in arch_view.blocks
    ]
    links_json: list[dict[str, Any]] = [
        {"from": l.source, "to": l.target, "count": l.count, "types": l.types}
        for l in arch_view.links
    ]
    edge_set_hash = compute_edge_set_hash(arch_view.links)
    ancestors = _ancestors_for_parent(parent)

    groups: list[dict] = []
    shared_services: list[dict] = []
    ungrouped_overview: dict | None = None
    c4_links: list[dict] = []

    if view == "capability":
        cap = build_capability_projection(conn, parent=parent, root=root, keep_file=keep_file, locale=locale)
        groups = cap["groups"]
        shared_services = cap["shared_services"]
        ungrouped_overview = cap["ungrouped_overview"]
    elif view == "logic":
        scope_files = ctx.file_set if parent is None else set(_files_of_block_ctx(ctx, parent))
        comm_buckets: dict[int, list[str]] = defaultdict(list)
        ungrouped_files: list[str] = []
        for f in sorted(scope_files):
            if f == EXTERNAL_FILE:
                continue
            cid = ctx.comm_of.get(f)
            if cid is None:
                ungrouped_files.append(f)
            else:
                comm_buckets[cid].append(f)
        for cid in sorted(comm_buckets):
            cfiles = comm_buckets[cid]
            groups.append({
                "id": f"com:{cid}",
                "label": ctx.comm_name.get(cid, f"Cụm {cid}"),
                "block_ids": sorted({
                    b.id for b in arch_view.blocks
                    if any(_block_matches_file(b.id, fp) for fp in cfiles)
                }),
                "files": cfiles,
            })
        ungrouped_ids = sorted({
            b.id for b in arch_view.blocks
            if any(_block_matches_file(b.id, fp) for fp in ungrouped_files)
        })
        ungrouped_overview = {
            "id": UNGROUPED_BLOCK_ID,
            "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
            "block_ids": ungrouped_ids,
            "files": ungrouped_files,
            "file_count": len(ungrouped_files),
            "reason": (
                "Files without an assigned community."
                if locale == "en"
                else "Các tệp chưa thuộc cộng đồng logic nào."
            ),
        }
    elif view == "swimlane":
        lane_buckets: dict[str, list[str]] = defaultdict(list)
        for b in arch_view.blocks:
            lane_buckets[_lane_role_for_block(b)].append(b.id)
        for role in ("presentation", "application", "domain", "data", "infrastructure", "tests"):
            if lane_buckets.get(role):
                groups.append({
                    "id": f"lane:{role}",
                    "label": role,
                    "block_ids": sorted(lane_buckets[role]),
                })
        ungrouped_ids = sorted(lane_buckets.get("ungrouped", []))
        ungrouped_overview = {
            "id": UNGROUPED_BLOCK_ID,
            "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
            "block_ids": ungrouped_ids,
            "files": [],
            "file_count": sum(b.size for b in arch_view.blocks if b.id in set(ungrouped_ids)),
            "reason": (
                "Blocks not mapped to a standard architectural swimlane."
                if locale == "en"
                else "Các khối chưa gán vào làn kiến trúc chuẩn."
            ),
        }
    elif view == "c4":
        for b in arch_view.blocks:
            role = _lane_role_for_block(b)
            c4_level = "container" if b.kind == "package" else "component"
            c4_links.append({
                "canonical_id": canonical_block_id(b.id),
                "c4_id": f"c4:{canonical_block_id(b.id)}",
                "c4_level": c4_level,
                "role": role,
                "label": b.label,
            })
        ungrouped_ids = [item["canonical_id"] for item in c4_links if item["role"] == "ungrouped"]
        ungrouped_overview = {
            "id": UNGROUPED_BLOCK_ID,
            "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
            "block_ids": ungrouped_ids,
            "files": [],
            "file_count": len(ungrouped_ids),
            "reason": (
                "Components without a specialized C4 layer role."
                if locale == "en"
                else "Các thành phần C4 chưa xếp vai trò tầng."
            ),
        }
    else:
        # `blocks` / `folder`: giữ thống kê tệp chưa có cộng đồng để thống nhất với các góc nhìn khác.
        ungrouped_files = [f for f in ctx.files if f != EXTERNAL_FILE and f not in ctx.comm_of]
        ungrouped_overview = {
            "id": UNGROUPED_BLOCK_ID,
            "label": "Uncategorized" if locale == "en" else "Chưa phân nhóm",
            "block_ids": [b.id for b in arch_view.blocks if b.kind == "file" and b.id[5:] not in ctx.comm_of],
            "files": ungrouped_files,
            "file_count": len(ungrouped_files),
            "reason": (
                "Files without community assignment in folder view."
                if locale == "en"
                else "Các tệp chưa gán cụm trong góc nhìn thư mục."
            ),
        }

    focus_info: dict | None = None
    if focus is not None:
        focus_cid = _focus_to_canonical(focus)
        visible_ids = {b["canonical_id"] for b in blocks_json}
        matched_id = focus_cid if focus_cid in visible_ids else (
            next(
                (
                    b["canonical_id"] for b in blocks_json
                    if focus_cid.startswith("file:") and _block_matches_file(b["canonical_id"], focus_cid[5:])
                ),
                None,
            )
        )
        if matched_id is None and focus_cid.startswith("dir:"):
            # Nếu thư mục chỉ có 1 tệp nên được thu gọn thành `file:<dir>/...`, vẫn khớp đúng khối đại diện của nó.
            dir_prefix = focus_cid[4:].rstrip("/") + "/"
            dir_matches = [
                b["canonical_id"] for b in blocks_json
                if b["canonical_id"].startswith(f"file:{dir_prefix}") or b["canonical_id"].startswith(f"dir:{dir_prefix}")
            ]
            if len(dir_matches) == 1:
                matched_id = dir_matches[0]
        if matched_id is not None:
            in_links = [l for l in links_json if canonical_block_id(l["to"]) == matched_id]
            out_links = [l for l in links_json if canonical_block_id(l["from"]) == matched_id]
            focus_info = {
                "requested": focus,
                "canonical_id": matched_id,
                "found": True,
                "ancestors": ancestors,
                "neighbors": {"in": in_links, "out": out_links},
                "reason": None,
            }
        else:
            focus_info = {
                "requested": focus,
                "canonical_id": focus_cid,
                "found": False,
                "ancestors": ancestors,
                "neighbors": {"in": [], "out": []},
                "reason": (
                    f"Selection '{focus}' is not present in '{view}' view; use Back to return."
                    if locale == "en"
                    else f"Không tìm thấy đối tượng '{focus}' trong góc nhìn '{view}'; bấm Quay lại để về vị trí trước."
                ),
                "suggested_action": "back",
            }

    return {
        "view": view,
        "parent": {"id": arch_view.parent[0], "label": arch_view.parent[1]} if arch_view.parent else None,
        "ancestors": ancestors,
        "blocks": blocks_json,
        "links": links_json,
        "groups": groups,
        "shared_services": shared_services,
        "ungrouped_overview": ungrouped_overview,
        "c4_links": c4_links,
        "focus": focus_info,
        "edge_set_hash": edge_set_hash,
        "parent_index_cached": True,
        "commit_sha": arch_view.commit_sha,
    }
