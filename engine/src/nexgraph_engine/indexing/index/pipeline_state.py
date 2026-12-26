"""Trạng thái đường lập chỉ mục kết hợp: chọn đường mặc định (đường nhóm cho FULL_SUPPORT, Graphify cho ngôn ngữ ngoài),
mốc đường dựng trên đĩa và phát hiện lệch đường giữa đồ thị đã công bố với cấu hình hiện tại (P1).

Lưu ý: KHÔNG import `discovery` / `adapters.graphify` ở đầu module! `pipeline/__init__.py` import `mode`
trước khi tiến trình con `pipeline/child.py` đặt `GRAPHIFY_OUT`; import `graphify` sớm sẽ làm
`graphify.paths` đọc sai `GRAPHIFY_OUT` (ghi nhầm sang `graphify-out/` thay vì `.nexgraph/`).
"""
from __future__ import annotations

import os
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING

from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.core.schema.db import UnsafeDatabasePathError, ensure_safe_nexgraph_path

if TYPE_CHECKING:
    from nexgraph_engine.storage.store.graph_store import GraphStore

PIPELINE_ENV = "NEXGRAPH_PIPELINE"
AUTO = "auto"
GRAPHIFY = "graphify"
LEGACY = "legacy"

LEGACY_BUILD = "legacy-build"
GRAPHIFY_COMPAT = "graphify-compat"


def _safe_out_path(root: Path, *parts: str, out_dir: Path | None = None) -> Path:
    """Trả đường dẫn tệp trạng thái an toàn (chặn symlink/junction `.nexgraph` và marker, BUG-07)."""
    if out_dir is None:
        return ensure_safe_nexgraph_path(root, *parts)
    base = Path(out_dir)
    if is_reparse_or_symlink(base):
        raise UnsafeDatabasePathError(f"Từ chối thư mục đầu ra symlink/junction không an toàn: {base}")
    current = base
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part or "\x00" in part:
            raise UnsafeDatabasePathError(f"Thành phần đường dẫn không hợp lệ: {part!r}")
        current = current / part
        if is_reparse_or_symlink(current):
            raise UnsafeDatabasePathError(f"Từ chối tệp mốc symlink/junction không an toàn: {current}")
    return current


def pipeline_mode() -> str:
    """Chế độ lập chỉ mục từ biến môi trường `NEXGRAPH_PIPELINE`.

    - `legacy`: ép chạy đường nhóm cho mọi dự án;
    - `graphify`: ép chạy đường Graphify (trừ khi job rơi về đường nhóm vì tuỳ chọn/Dart);
    - không đặt / giá trị khác: `auto` — đường kết hợp (đường nhóm cho `FULL_SUPPORT`, Graphify cho ngôn ngữ ngoài).
    """
    raw = (os.environ.get(PIPELINE_ENV) or "").strip().lower()
    if raw == LEGACY:
        return LEGACY
    if raw == GRAPHIFY:
        return GRAPHIFY
    return AUTO


def built_with_legacy(root: Path, *, out_dir: Path | None = None) -> bool:
    try:
        marker = _safe_out_path(root, LEGACY_BUILD, out_dir=out_dir)
    except UnsafeDatabasePathError:
        return False
    return marker.is_file()


def is_compat_build(root: Path, *, out_dir: Path | None = None) -> bool:
    try:
        marker = _safe_out_path(root, GRAPHIFY_COMPAT, out_dir=out_dir)
    except UnsafeDatabasePathError:
        return False
    return marker.is_file()


def write_build_markers(root: Path, pipeline: str, *, compat: bool = False, out_dir: Path | None = None) -> None:
    """Ghi/xoá mốc đường dựng trên thư mục lưu trữ (`.nexgraph/` hoặc `app_dir`), luôn qua kiểm symlink."""
    out = _safe_out_path(root, out_dir=out_dir)
    legacy_marker = _safe_out_path(root, LEGACY_BUILD, out_dir=out_dir)
    compat_marker = _safe_out_path(root, GRAPHIFY_COMPAT, out_dir=out_dir)
    if pipeline == LEGACY:
        out.mkdir(parents=True, exist_ok=True)
        legacy_marker.write_text("graph.db dựng bằng đường nhóm; refresh dùng đường nhóm.\n", encoding="utf-8")
        with suppress(FileNotFoundError):
            compat_marker.unlink()
    else:
        with suppress(FileNotFoundError):
            legacy_marker.unlink()
        if compat:
            out.mkdir(parents=True, exist_ok=True)
            compat_marker.write_text("graph.db dựng bằng chế độ Tương thích Graphify.\n", encoding="utf-8")
        else:
            with suppress(FileNotFoundError):
                compat_marker.unlink()


def project_code_counts(root: Path, *, exclude: list[str] | None = None) -> tuple[int, int]:
    """Đếm số tệp `(full_support_count, other_code_count)` để tránh 1 tệp `.py`/`.js` kéo cả kho Go/Rust sang LEGACY."""
    import pathspec

    from nexgraph_engine.adapters.graphify.extract import activate_language_overrides
    from nexgraph_engine.indexing.index.discovery import (
        ALWAYS_SKIP_DIRS,
        CONFIG_LANGUAGES,
        FLUTTER_NATIVE_DIRS,
        FULL_SUPPORT,
        GENERATED_SUFFIXES,
        MINIFIED_SUFFIXES,
        SKIP_DIRS,
        Rule,
        _any_pattern,
        _ignored,
        _load_ignore,
        is_dart_project,
        is_flutter_project,
        is_next_static,
        language_of,
    )

    root = Path(root)
    if not root.is_dir():
        return 0, 0
    if is_dart_project(root):
        return 1, 0

    rc_map = {ext: language_of("x" + target) for ext, target in activate_language_overrides(root).items()}
    language_map = {k: v for k, v in rc_map.items() if v} or None
    flutter_root = is_flutter_project(root)
    base_rules: list[Rule] = []
    if exclude:
        user_spec = pathspec.PathSpec.from_lines("gitignore", exclude)
        base_rules = [("", user_spec, _any_pattern(user_spec))]

    full_count = 0
    other_count = 0

    def walk(directory: Path, rel_dir: str, rules: list[Rule]) -> None:
        nonlocal full_count, other_count
        spec = _load_ignore(directory)
        if spec is not None:
            rules = [*rules, (rel_dir, spec, _any_pattern(spec))]
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if entry.is_symlink() or "\\" in entry.name:
                continue
            rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if entry.name in ALWAYS_SKIP_DIRS or entry.name in SKIP_DIRS or entry.name.startswith("."):
                    continue
                if flutter_root and rel_dir == "" and entry.name in FLUTTER_NATIVE_DIRS:
                    continue
                if _ignored(rel + "/", rules):
                    continue
                walk(Path(entry.path), rel, rules)
            elif is_file:
                if entry.name.endswith(GENERATED_SUFFIXES):
                    continue
                if entry.name.lower().endswith(MINIFIED_SUFFIXES) or is_next_static(rel):
                    continue
                # Không cần đọc đầu tệp (.h/.m đều không nằm trong FULL_SUPPORT), tránh mở hàng nghìn tệp.
                language = language_of(rel, None, language_map)
                if language is None or language in CONFIG_LANGUAGES:
                    continue
                if _ignored(rel, rules):
                    continue
                if language in FULL_SUPPORT:
                    full_count += 1
                else:
                    other_count += 1

    walk(root, "", base_rules)
    return full_count, other_count


def project_code_support(root: Path, *, exclude: list[str] | None = None) -> tuple[bool, bool]:
    """Xác định `(has_full_support, has_other_code)` của cây dự án."""
    full_count, other_count = project_code_counts(root, exclude=exclude)
    return full_count > 0, other_count > 0


def prefers_legacy_for_auto(root: Path, *, exclude: list[str] | None = None) -> bool:
    """Pipeline SQLite thống nhất mặc định (2B — v0.3.1): mọi ngôn ngữ chạy trực tiếp vào SQLite v10
    không qua tiến trình con `graph.json` trung gian (chế độ `graphify_compat=True` / `NEXGRAPH_PIPELINE=graphify`
    vẫn giữ nguyên để xuất tương thích Graphify khi người dùng yêu cầu).
    """
    del root, exclude
    return True


def has_full_support_files(root: Path, *, exclude: list[str] | None = None) -> bool:
    return project_code_support(root, exclude=exclude)[0]


def _has_extra_sources(store: GraphStore) -> bool:
    from nexgraph_engine.indexing.index.extra_sources import PREFIX as EXTRA_SOURCE_PREFIX

    return store.conn.execute(
        "SELECT 1 FROM tep WHERE duong_dan_tuong_doi LIKE ? LIMIT 1",
        (f"{EXTRA_SOURCE_PREFIX}%",),
    ).fetchone() is not None


def store_requires_legacy(store: GraphStore, root: Path) -> bool:
    """True nếu lần lập chỉ mục đã lưu dùng tuỳ chọn chỉ có ở đường nhóm (subdir, docs, media, config, sources, Dart)."""
    from nexgraph_engine.indexing.index.discovery import is_dart_project

    docs, media = store.last_doc_flags()
    return bool(
        store.last_scope()
        or docs
        or media
        or store.last_image_flag()
        or store.last_config_flag()
        or is_dart_project(root)
        or _has_extra_sources(store)
    )


def built_pipeline(store: GraphStore, root: Path, *, out_dir: Path | None = None) -> str | None:
    """Xác định đường đã dựng `graph.db` hiện tại (`legacy` / `graphify`), hoặc `None` nếu chưa lập chỉ mục."""
    if not store.has_published_graph():
        return None
    if built_with_legacy(root, out_dir=out_dir):
        return LEGACY
    has_repo = store.conn.execute(
        "SELECT 1 FROM nut WHERE loai_nut = 'repository' LIMIT 1"
    ).fetchone() is not None
    if has_repo:
        return LEGACY
    try:
        has_graph_json = _safe_out_path(root, "graph.json", out_dir=out_dir).is_file()
    except UnsafeDatabasePathError:
        has_graph_json = False
    if has_graph_json or is_compat_build(root, out_dir=out_dir):
        return GRAPHIFY
    has_nodes = store.conn.execute("SELECT 1 FROM nut LIMIT 1").fetchone() is not None
    return GRAPHIFY if has_nodes else LEGACY


def expected_pipeline(store: GraphStore, root: Path, *, out_dir: Path | None = None) -> str:
    """Đường lập chỉ mục kỳ vọng cho dự án ở chế độ hiện tại (tôn trọng `NEXGRAPH_PIPELINE` và `graphify-compat`)."""
    mode = pipeline_mode()
    if mode == LEGACY:
        return LEGACY
    if store_requires_legacy(store, root):
        return LEGACY
    if mode == GRAPHIFY or is_compat_build(root, out_dir=out_dir):
        return GRAPHIFY
    return LEGACY if prefers_legacy_for_auto(root, exclude=store.last_exclude()) else GRAPHIFY
