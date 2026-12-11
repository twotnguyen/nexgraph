"""Quét thư mục project: chọn tệp mã cần phân tích, bỏ tệp sinh tự động, thư mục build và mọi symlink."""
from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath

import pathspec
from nexgraph_engine.adapters.graphify.extract import DOC_EXTENSIONS as _GRAPHIFY_DOC_EXTS
from nexgraph_engine.adapters.graphify.extract import _get_extractor
from nexgraph_engine.adapters.graphify.extract import activate_language_overrides
from nexgraph_engine.adapters.graphify.extract import _CONFIG_JSON_NAMES

from nexgraph_engine.indexing.docs import media as _media

# Thư mục luôn bỏ (spec §5.5); `.nexgraph/` là dữ liệu của chính NexGraph.
# `.git`/`.nexgraph` không bao giờ lập chỉ mục; các mục còn lại (và thư mục ẩn nói chung) chỉ bị bỏ mặc định —
# người dùng chọn rõ một package trong đó (monorepo) thì vẫn đi vào.
ALWAYS_SKIP_DIRS = frozenset({".git", ".nexgraph"})
SKIP_DIRS = frozenset({"build", ".dart_tool", "node_modules", "dist", "__pycache__", ".venv", "venv",
                       "vendor", "third_party"})
# Thư mục runner nền tảng sinh mặc định bởi `flutter create`: chỉ bỏ ở gốc dự án Flutter
# (khi `is_flutter_project(root)` đúng), không bỏ nếu người dùng chọn `subdir` bên trong hoặc dự án không phải Flutter.
FLUTTER_NATIVE_DIRS = frozenset({"android", "ios", "macos", "linux", "windows", "web"})
_FLUTTER_PUBSPEC_RE = re.compile(r"(?m)^\s*(?:sdk:\s*flutter\b|flutter\s*:)")
_PUBSPEC_HEAD_BYTES = 64 * 1024
GENERATED_SUFFIXES = (".g.dart", ".freezed.dart", ".gr.dart", ".config.dart", ".mocks.dart",
                      "_generated.dart", ".pb.dart")
# Tệp đã rút gọn/nhúng: không có cấu trúc đọc được, chỉ làm phình đồ thị (spec §5.5).
MINIFIED_SUFFIXES = (".min.js", ".min.mjs", ".min.cjs", ".min.css", ".bundle.js", ".bundle.mjs",
                     ".bundle.css", "-min.js", "-min.css")
# Bundle Next.js: tên tệp băm, nội dung rút gọn trên một dòng — E3 (#36) chỉ chặn *.min.js nên hai tệp
# trong `plugins/…/_next/static/chunks/` của open-design vẫn lọt, tốn 57 s CPU và nhét 2.812 nút nhiễu.
BUNDLE_DIR_NAMES = ("_next", "static")
# Tệp JS/CSS rút gọn: đọc đầu tệp rồi đo byte/dòng (không đọc cả tệp lớn). Dưới DENSE_MIN_BYTES thì bỏ qua
# phép đoán để không loại nhầm tệp nhỏ vài dòng.
DENSE_SUFFIXES = (".js", ".mjs", ".cjs", ".jsx", ".css")
DENSE_MIN_BYTES = 64 * 1024
DENSE_HEAD_BYTES = 64 * 1024
DENSE_BYTES_PER_LINE = 500

# Tên cố định cho các ngôn ngữ có từ trước W2 (giữ dữ liệu cũ). Ngôn ngữ khác lấy từ extractor của graphify.
LANGUAGE_BY_EXT = {
    ".dart": "dart", ".py": "python",
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".cs": "csharp", ".cshtml": "csharp", ".razor": "csharp",
    ".go": "go", ".java": "java",  # mức chung (spec §6.3 kịch bản 3): cấu trúc và lời gọi cùng tệp của extractor gốc
}
# Bảng đuôi tệp dự phòng khi `_get_extractor` bị chặn nạp DLL (`ImportError`/`OSError`) ở môi trường có Application Control.
_FALLBACK_LANGUAGE_BY_EXT: dict[str, str] = {
    ".rs": "rust", ".r": "r", ".sol": "solidity", ".groovy": "groovy", ".gradle": "groovy",
    ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp",
    ".cu": "cpp", ".cuh": "cpp", ".metal": "cpp", ".rb": "ruby", ".rake": "ruby",
    ".cbl": "cobol", ".cob": "cobol", ".cobol": "cobol", ".cpy": "cobol",
    ".vb": "vbnet", ".kt": "kotlin", ".kts": "kotlin", ".scala": "scala", ".php": "php",
    ".swift": "swift", ".lua": "lua", ".luau": "lua", ".toc": "lua", ".zig": "zig",
    ".ps1": "powershell", ".psm1": "powershell", ".psd1": "powershell_manifest",
    ".ex": "elixir", ".exs": "elixir", ".erl": "erlang", ".hrl": "erlang", ".escript": "erlang",
    ".mm": "objc", ".jl": "julia",
    ".f": "fortran", ".f90": "fortran", ".f95": "fortran", ".f03": "fortran", ".f08": "fortran",
    ".vue": "vue", ".svelte": "svelte", ".astro": "astro", ".ejs": "ejs",
    ".ml": "ocaml", ".mli": "ocaml",
    ".lisp": "commonlisp", ".cl": "commonlisp", ".lsp": "commonlisp", ".asd": "commonlisp",
    ".v": "verilog", ".sv": "verilog", ".svh": "verilog", ".vh": "verilog",
    ".sql": "sql", ".prisma": "prisma", ".pas": "pascal", ".pp": "pascal", ".dpr": "pascal", ".dpk": "pascal", ".lpr": "pascal", ".inc": "pascal",
    ".sh": "bash", ".bash": "bash", ".json": "json", ".yaml": "yaml", ".yml": "yaml",
    ".tf": "terraform", ".tfvars": "terraform", ".hcl": "terraform",
    ".dm": "dm", ".dme": "dm", ".robot": "robot", ".resource": "robot", ".cls": "apex", ".trigger": "apex",
}
FULL_SUPPORT = frozenset({"dart", "python", "typescript", "javascript", "csharp"})
SCHEMA_LANGUAGE_BY_EXT = {".prisma": "prisma"}
SCHEMA_LANGUAGES = frozenset(SCHEMA_LANGUAGE_BY_EXT.values())
SQLITE_DB_EXTS = frozenset({".sqlite", ".sqlite3", ".db"})
_SQLITE_MAGIC = b"SQLite format 3\x00"
# Tài liệu và media chỉ vào graph khi người dùng bật trong Tuỳ chọn index (F10 mục 6a).
DOC_LANGUAGE_BY_EXT = {".md": "markdown", ".mdx": "markdown", ".qmd": "markdown", ".skill": "markdown",
                       ".txt": "text", ".rst": "text", ".j2": "text", ".jinja": "text", ".jinja2": "text",
                       ".html": "html", ".htm": "html", ".docx": "docx", ".xlsx": "xlsx", ".pdf": "pdf"}
MEDIA_EXTS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".mp4", ".mov", ".webm", ".mkv"})
IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"})  # nút tệp; nội dung chỉ có khi chạy AI (W9)
# Lối tắt Google Workspace: vào graph khi bật "Tài liệu" và máy có `gws` (W6); chữ được xuất và cache như bản chép lời.
GOOGLE_WORKSPACE_EXTS = frozenset({".gdoc", ".gsheet", ".gslides"})
DOC_LANGUAGES = frozenset({*DOC_LANGUAGE_BY_EXT.values(), "media", "image", "google_workspace"})
# JSON chỉ là code khi là cấu hình/manifest: JSON dữ liệu (fixture, dataset) làm phình đồ thị (graphify #1224).
_CONFIG_JSON_PREFIXES = ("tsconfig", "jsconfig")
# Tệp cấu hình chỉ vào graph khi bật "Tệp cấu hình" trong Tuỳ chọn index (W2), để index mặc định giữ nguyên kết quả.
CONFIG_LANGUAGES = frozenset({"json", "yaml", "package_manifest", "mcp_config"})
MAX_MEDIA_BYTES = 500_000_000
_TEST_DIRS = frozenset({"test", "tests", "__tests__", "integration_test"})
_TEST_SUFFIXES = ("_test.dart", "_test.py", ".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx",
                  ".test.mts", ".spec.mts", ".test.js", ".spec.js", ".test.jsx", ".spec.jsx",
                  "_test.go", "Test.java", "Tests.java", "Test.cs", "Tests.cs",
                  "_spec.rb", "_test.rb", "Test.kt", "Tests.kt", "_test.rs", "Test.php", "Tests.swift")


@dataclass(frozen=True)
class DiscoveredFile:
    rel_path: str
    language: str
    size: int
    mtime: int
    is_test: bool
    oversized: bool
    path: str | None = None  # đường dẫn thật khi tệp thuộc gốc phụ `sources/` (nằm ngoài dự án)

    def location(self, root: Path) -> Path:
        return Path(self.path) if self.path else Path(root) / self.rel_path


def language_of(rel_path: str, root: Path | None = None, language_map: dict[str, str] | None = None) -> str | None:
    """Ngôn ngữ code của tệp, None nếu không phải code. `root` cho phép graphify đọc đầu tệp để phân biệt (.h, .m)."""
    ext = os.path.splitext(rel_path)[1].lower()
    if language_map and ext in language_map:
        return language_map[ext]
    if ext in LANGUAGE_BY_EXT:
        return LANGUAGE_BY_EXT[ext]
    if ext in SCHEMA_LANGUAGE_BY_EXT:
        return SCHEMA_LANGUAGE_BY_EXT[ext]
    name = rel_path.rsplit("/", 1)[-1]
    if ext in _GRAPHIFY_DOC_EXTS or ext in IMAGE_EXTS or ext in MEDIA_EXTS:
        return None
    if ext == ".json" and not _is_config_json_name(name):
        return None
    path = Path(root) / rel_path if root is not None else Path(rel_path)
    try:
        extractor = _get_extractor(path, sniff_headers=root is not None)
    except (ImportError, OSError):
        return _FALLBACK_LANGUAGE_BY_EXT.get(ext)
    return extractor.__name__.removeprefix("extract_") if extractor is not None else None


def _is_config_json_name(name: str) -> bool:
    low = name.lower()
    if "lock" in low:
        return False
    return low in _CONFIG_JSON_NAMES or low.startswith(_CONFIG_JSON_PREFIXES) or low.endswith("mcp.json")


def is_test_path(rel_path: str) -> bool:
    parts = rel_path.split("/")
    name = parts[-1]
    return (bool(_TEST_DIRS & set(parts[:-1])) or name.endswith(_TEST_SUFFIXES)
            or (name.startswith("test_") and name.endswith((".py", ".sh"))))


def is_dart_project(root: Path) -> bool:
    """True nếu thư mục gốc có tệp `pubspec.yaml` thật (dự án Dart/Flutter chuẩn)."""
    pubspec = Path(root) / "pubspec.yaml"
    try:
        return not pubspec.is_symlink() and pubspec.is_file()
    except OSError:
        return False


def is_flutter_project(root: Path) -> bool:
    """True nếu gốc dự án là dự án Flutter (`pubspec.yaml` có tham chiếu SDK/mục `flutter`)."""
    if not is_dart_project(root):
        return False
    pubspec = Path(root) / "pubspec.yaml"
    try:
        with pubspec.open("rb") as fh:
            head = fh.read(_PUBSPEC_HEAD_BYTES).decode("utf-8", errors="replace")
    except OSError:
        return False
    return bool(_FLUTTER_PUBSPEC_RE.search(head))


def is_next_static(rel_path: str) -> bool:
    """Tệp nằm trong `<…>/_next/static/` — bundle do Next.js sinh, không có cấu trúc đọc được."""
    parts = rel_path.lower().split("/")
    return any(a == BUNDLE_DIR_NAMES[0] and b == BUNDLE_DIR_NAMES[1] for a, b in zip(parts, parts[1:], strict=False))


def chosen_inside_next(subdir: str | None) -> bool:
    """Người dùng chọn rõ `_next` hoặc một thư mục con của nó ⇒ `_next/static` vẫn được lập chỉ mục.

    Chọn thư mục CHA (ví dụ `apps/site`) thì KHÔNG: review-53 Minor 3 — phép thử cũ
    (`rel.startswith(subdir + "/")`) áp lên **tệp** nên chọn cha là bật lại toàn bộ `_next/static`,
    trong khi ý định chỉ là "chọn rõ package trong `_next/static`".
    """
    if subdir is None:
        return False
    return any(part == BUNDLE_DIR_NAMES[0] for part in subdir.lower().split("/"))


def is_dense_minified(path: Path, size: int) -> bool:
    """Tệp JS/CSS rút gọn: đọc đầu tệp (không đọc cả tệp lớn) rồi đo byte/dòng.

    Bundle thật của open-design: 925 KB / 1.150 dòng (804 B/dòng) và 496 KB / 9 dòng (55.111 B/dòng);
    mã viết tay hiếm khi quá 500 B/dòng. Chỉ áp cho JS/CSS và tệp từ 64 KB để không loại nhầm tệp nhỏ.
    """
    if size < DENSE_MIN_BYTES or not path.name.lower().endswith(DENSE_SUFFIXES):
        return False
    try:
        with open(path, "rb") as fh:
            head = fh.read(DENSE_HEAD_BYTES)
    except OSError:
        return False
    lines = head.count(b"\n") + 1
    return len(head) / lines > DENSE_BYTES_PER_LINE


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_ignore(directory: Path) -> pathspec.PathSpec | None:
    gi = directory / ".gitignore"
    try:
        lines = gi.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    return pathspec.PathSpec.from_lines("gitignore", lines)


def _any_pattern(spec: pathspec.PathSpec) -> re.Pattern | None:
    """Một regex gộp mọi mẫu của tệp .gitignore. Không khớp regex này thì không mẫu nào khớp, nên chắc chắn
    không bị bỏ qua; có khớp mới hỏi pathspec (mẫu phủ định `!` cần đúng thứ tự). Phần lớn tệp không khớp gì:
    quét 17.000 tệp với .gitignore 340 dòng nhanh hơn khoảng ba lần."""
    parts = [p.regex.pattern for p in spec.patterns if getattr(p, "regex", None) is not None]
    try:
        return re.compile("|".join(f"(?:{x})" for x in parts)) if parts else None
    except re.error:  # nhóm đặt tên trùng nhau ở bản pathspec khác: dùng đường chậm
        return None


Rule = tuple[str, pathspec.PathSpec, "re.Pattern | None"]  # (thư mục chứa .gitignore, mẫu, regex gộp)


def _ignored(rel: str, rules: list[Rule]) -> bool:
    for base, spec, quick in rules:
        sub = rel[len(base) + 1:] if base else rel
        if quick is not None and not quick.search(sub):
            continue
        if spec.match_file(sub):
            return True
    return False


def _language(root: Path, rel: str, include_docs: bool, include_media: bool,
              language_map: dict[str, str] | None, include_config: bool = False,
              include_images: bool = False) -> str | None:
    ext = os.path.splitext(rel)[1].lower()
    if include_docs and ext in DOC_LANGUAGE_BY_EXT and not (language_map and ext in language_map):
        return DOC_LANGUAGE_BY_EXT[ext]
    if include_docs and ext in GOOGLE_WORKSPACE_EXTS:
        return "google_workspace" if _media.has_gws() else None
    if include_media and ext in MEDIA_EXTS:
        return "media"
    # Ảnh có cờ riêng (E10): bản đóng gói không có faster-whisper nên `include_media` bị khoá ở UI,
    # trong khi tính năng AI mô tả ảnh (W9) vẫn dùng được. `include_media=true` vẫn bao gồm ảnh (tương thích).
    if (include_media or include_images) and ext in IMAGE_EXTS:
        return "image"
    language = language_of(rel, root, language_map)
    if language in CONFIG_LANGUAGES and not include_config:
        return None
    return language


def _inside_subdir(rel_dir: str, subdir: str | None) -> bool:
    return subdir is None or rel_dir == subdir or rel_dir.startswith(subdir + "/")


def _on_path_to_subdir(rel_dir: str, subdir: str | None) -> bool:
    return subdir is not None and subdir.startswith(rel_dir + "/")


def _should_enter_dir(
    name: str,
    rel: str,
    rel_dir: str,
    *,
    subdir: str | None,
    flutter_root: bool,
    rules: list[Rule],
) -> bool:
    selected = subdir is not None and (_inside_subdir(rel, subdir) or _on_path_to_subdir(rel, subdir))
    if name in ALWAYS_SKIP_DIRS:
        return False
    if not selected and (name in SKIP_DIRS or name.startswith(".")):
        return False
    if not selected and flutter_root and rel_dir == "" and name in FLUTTER_NATIVE_DIRS:
        return False
    if _ignored(rel + "/", rules):
        return False
    return subdir is None or selected


def _discover_file_entry(
    entry: os.DirEntry[str],
    *,
    root: Path,
    rel: str,
    rel_dir: str,
    subdir: str | None,
    rules: list[Rule],
    include_docs: bool,
    include_media: bool,
    include_config: bool,
    include_images: bool,
    language_map: dict[str, str],
    max_file_bytes: int,
    unreadable: list[str] | None,
    skip_stats: dict[str, int] | None,
) -> DiscoveredFile | None:
    language = _language(root, rel, include_docs, include_media, language_map, include_config, include_images)
    if not _inside_subdir(rel_dir, subdir) or language is None or entry.name.endswith(GENERATED_SUFFIXES):
        return None
    if _ignored(rel, rules):
        return None
    chosen = chosen_inside_next(subdir)
    if entry.name.lower().endswith(MINIFIED_SUFFIXES) or (not chosen and is_next_static(rel)):
        if skip_stats is not None:
            skip_stats["bundle"] = skip_stats.get("bundle", 0) + 1
        return None
    try:
        st = entry.stat(follow_symlinks=False)
    except OSError:
        if unreadable is not None:
            unreadable.append(rel)
        return None
    if is_dense_minified(Path(entry.path), st.st_size):
        if skip_stats is not None:
            skip_stats["dense"] = skip_stats.get("dense", 0) + 1
        return None
    doc = language in DOC_LANGUAGES
    cap = MAX_MEDIA_BYTES if language in ("media", "image") else max_file_bytes
    return DiscoveredFile(rel, language, st.st_size, int(st.st_mtime), not doc and is_test_path(rel), st.st_size > cap)


def discover(root: Path, *, max_file_bytes: int = 2_000_000, subdir: str | None = None,
             exclude: list[str] | None = None, include_docs: bool = False,
             include_media: bool = False, language_map: dict[str, str] | None = None,
             include_config: bool = False, sources_dir: Path | None = None,
             unreadable: list[str] | None = None,
             skip_stats: dict[str, int] | None = None,
             include_images: bool = False) -> Iterator[DiscoveredFile]:
    """`sources_dir`: nguồn tải từ URL (`<data_dir>/sources/<pid>/`), vào graph dưới dạng `sources/<tên>`.

    `include_images`: thêm ảnh cục bộ (`.png`, `.jpg`, …) dưới dạng nút tệp ngôn ngữ `image` mà không
    cần bật `include_media` (audio/video); `include_media=true` vẫn bao gồm ảnh như trước (E10).

    `unreadable`: nếu truyền một list, đường dẫn tương đối của thư mục/tệp không đọc được (chmod 000,
    ổ đĩa rút…) được thêm vào đó thay vì bỏ qua im lặng (A1 F6) — index vẫn chạy tiếp.

    `skip_stats`: nếu truyền dict thì cộng dồn số tệp bị bỏ theo lý do (`bundle`, `dense`) — kết quả job
    dùng để báo cho người dùng biết đã bỏ bao nhiêu tệp sinh tự động (PERF-L mục 3).
    """
    root = Path(root)
    found: list[DiscoveredFile] = []
    # `.graphifyrc` của dự án (language.inc = php): graphify áp cùng ánh xạ này khi extract() nên hai bên khớp nhau.
    rc_map = {ext: language_of("x" + target) for ext, target in activate_language_overrides(root).items()}
    resolved_lang_map = {**{k: v for k, v in rc_map.items() if v}, **(language_map or {})}
    flutter_root = is_flutter_project(root)
    base_rules: list[Rule] = []
    if exclude:
        user_spec = pathspec.PathSpec.from_lines("gitignore", exclude)
        base_rules = [("", user_spec, _any_pattern(user_spec))]

    def walk(directory: Path, rel_dir: str, rules: list[Rule]) -> None:
        spec = _load_ignore(directory)
        if spec is not None:
            rules = [*rules, (rel_dir, spec, _any_pattern(spec))]
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            if unreadable is not None and rel_dir:
                unreadable.append(rel_dir)
            return
        for entry in entries:
            if entry.is_symlink() or "\\" in entry.name:
                continue  # không theo symlink (tránh vòng lặp và đọc ngoài project); tên có \ vi phạm RB3
            rel = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = not is_dir and entry.is_file(follow_symlinks=False)
            except OSError:
                if unreadable is not None:
                    unreadable.append(rel)
                continue
            if is_dir:
                if _should_enter_dir(entry.name, rel, rel_dir, subdir=subdir, flutter_root=flutter_root, rules=rules):
                    walk(Path(entry.path), rel, rules)
            elif is_file:
                item = _discover_file_entry(
                    entry, root=root, rel=rel, rel_dir=rel_dir, subdir=subdir, rules=rules,
                    include_docs=include_docs, include_media=include_media, include_config=include_config,
                    include_images=include_images, language_map=resolved_lang_map, max_file_bytes=max_file_bytes,
                    unreadable=unreadable, skip_stats=skip_stats,
                )
                if item is not None:
                    found.append(item)

    walk(root, "", base_rules)
    if sources_dir is not None:
        found += _discover_sources(Path(sources_dir), root, base_rules, max_file_bytes)
    yield from sorted(found, key=lambda f: f.rel_path)


SOURCES_PREFIX = "sources/"


def flat_name(name: str) -> bool:
    """Tên tệp phẳng an toàn trong thư mục nguồn: không ẩn, không có dấu phân cách, ổ đĩa Windows hay `:` (ADS)."""
    return bool(name) and not name.startswith(".") and not any(c in name for c in "/\\:") \
        and not PureWindowsPath(name).drive


def source_path(root: Path, rel: str, sources_dir: Path | None) -> Path | None:
    """Đường dẫn thật của `sources/<tên>` thuộc gốc phụ; None nếu tệp thuộc dự án hoặc không có gốc phụ."""
    name = rel.removeprefix(SOURCES_PREFIX)
    if (sources_dir is None or name == rel or not flat_name(name) or os.path.lexists(Path(root) / rel)):
        return None
    return Path(sources_dir) / name


def _discover_sources(directory: Path, root: Path, rules: list[Rule], max_file_bytes: int) -> list[DiscoveredFile]:
    """Gốc phụ phẳng: người dùng đã chủ động thêm nên luôn nhận tài liệu/ảnh/media, bỏ qua phạm vi thư mục con.
    Đường dẫn trùng một mục có thật trong dự án thì dự án được ưu tiên (cùng quy tắc với `source_path`)."""
    try:
        entries = sorted(os.scandir(directory), key=lambda e: e.name)
    except OSError:
        return []
    out = []
    for entry in entries:
        rel = SOURCES_PREFIX + entry.name
        if (entry.name.startswith(".") or "\\" in entry.name or os.path.lexists(root / rel)
                or not entry.is_file(follow_symlinks=False) or _ignored(rel, rules)):
            continue
        language = _language(directory, entry.name, True, True, None)
        if language not in DOC_LANGUAGES:
            continue
        st = entry.stat(follow_symlinks=False)
        cap = MAX_MEDIA_BYTES if language in ("media", "image") else max_file_bytes
        out.append(DiscoveredFile(rel, language, st.st_size, int(st.st_mtime), False, st.st_size > cap,
                                  path=entry.path))
    return out


def is_batch_language(language: str) -> bool:
    """Ngôn ngữ mức chung có lời gọi liên tệp lấy từ extract() cả lô (W2): không phải 5 ngôn ngữ đầy đủ, tài liệu, cấu hình, schema."""
    return (
        language not in FULL_SUPPORT
        and language not in DOC_LANGUAGES
        and language not in CONFIG_LANGUAGES
        and language not in SCHEMA_LANGUAGES
    )


def _is_sqlite_file(path: Path) -> bool:
    try:
        with path.open("rb") as fh:
            return fh.read(16) == _SQLITE_MAGIC
    except OSError:
        return False


def discover_sqlite_files(
    root: Path,
    *,
    subdir: str | None = None,
    exclude: list[str] | None = None,
    max_file_bytes: int = 50_000_000,
) -> list[str]:
    """Liệt kê tệp `.sqlite`/`.sqlite3`/`.db` thật (kiểm magic bytes) trong dự án, bỏ `.nexgraph/` và symlink."""
    root = Path(root)
    flutter_root = is_flutter_project(root)
    base_rules: list[Rule] = []
    if exclude:
        user_spec = pathspec.PathSpec.from_lines("gitignore", exclude)
        base_rules = [("", user_spec, _any_pattern(user_spec))]
    found: list[str] = []

    def walk(directory: Path, rel_dir: str, rules: list[Rule]) -> None:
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
                if _should_enter_dir(entry.name, rel, rel_dir, subdir=subdir, flutter_root=flutter_root, rules=rules):
                    walk(Path(entry.path), rel, rules)
            elif is_file and _inside_subdir(rel_dir, subdir):
                ext = os.path.splitext(entry.name)[1].lower()
                if ext not in SQLITE_DB_EXTS or _ignored(rel, rules):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if 100 <= st.st_size <= max_file_bytes and _is_sqlite_file(Path(entry.path)):
                    found.append(rel)

    walk(root, "", base_rules)
    return sorted(found)
