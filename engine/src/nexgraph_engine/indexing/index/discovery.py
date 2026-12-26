"""Quét thư mục project: chọn tệp mã cần phân tích, bỏ tệp sinh tự động, thư mục build và mọi symlink."""
from __future__ import annotations

import hashlib
import logging
import os
import re
import sys
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath

import pathspec
from nexgraph_engine.adapters.graphify.extract import DOC_EXTENSIONS as _GRAPHIFY_DOC_EXTS
from nexgraph_engine.adapters.graphify.extract import _CONFIG_JSON_NAMES
from nexgraph_engine.adapters.graphify.extract import _CREDENTIAL_STORE_DIRS
from nexgraph_engine.adapters.graphify.extract import _get_extractor
from nexgraph_engine.adapters.graphify.extract import _is_sensitive
from nexgraph_engine.adapters.graphify.extract import activate_language_overrides

from nexgraph_engine.indexing.docs import media as _media

logger = logging.getLogger(__name__)

# Thư mục luôn bỏ (spec §5.5); `.nexgraph/` là dữ liệu của chính NexGraph.
# `.git`/`.nexgraph` không bao giờ lập chỉ mục; các mục còn lại (và thư mục ẩn nói chung) chỉ bị bỏ mặc định —
# người dùng chọn rõ một package trong đó (monorepo) thì vẫn đi vào.
ALWAYS_SKIP_DIRS = frozenset({".git", ".nexgraph"})
SKIP_DIRS = frozenset({
    "build", ".dart_tool", "node_modules", "dist", "__pycache__", ".venv", "venv",
    "vendor", "vendored", "third_party", "target", "coverage", "htmlcov", "__snapshots__",
    "Pods", "DerivedData", "storybook-static", "_build", "obj", "zig-out",
})
# Các thư mục hay trùng tên với thư mục mã nguồn/tài liệu thật (vd. `src/build/`, `src/dist/`, `docs/.../build/`):
# chỉ bỏ ở cấp gốc hoặc ngoài cây mã nguồn/tài liệu (`_SOURCE_OR_DOC_ANCESTORS`).
_CONTEXT_SENSITIVE_SKIP_DIRS = frozenset({"build", "dist", "out", "vendor", "obj"})
_SOURCE_OR_DOC_ANCESTORS = frozenset({"src", "lib", "pkg", "internal", "docs", "doc", "content", "pages"})
# Thư mục runner nền tảng sinh mặc định bởi `flutter create`: chỉ bỏ ở gốc dự án Flutter
# (khi `is_flutter_project(root)` đúng), không bỏ nếu người dùng chọn `subdir` bên trong hoặc dự án không phải Flutter.
FLUTTER_NATIVE_DIRS = frozenset({"android", "ios", "macos", "linux", "windows", "web"})
_FLUTTER_PUBSPEC_RE = re.compile(r"(?m)^\s*(?:sdk:\s*flutter\b|flutter\s*:)")
_PUBSPEC_HEAD_BYTES = 64 * 1024
GENERATED_SUFFIXES = (
    ".g.dart", ".freezed.dart", ".gr.dart", ".config.dart", ".mocks.dart",
    "_generated.dart", ".pb.dart",
    ".pb.go", "_pb2.py", ".pb.cc", ".pb.h", ".generated.ts",
)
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
MEDIA_EXTS = _media.MEDIA_EXTS
IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"})  # nút tệp; nội dung chỉ có khi chạy AI (W9)
# Lối tắt Google Workspace: vào graph khi bật "Tài liệu" và máy có `gws` (W6); chữ được xuất và cache như bản chép lời.
GOOGLE_WORKSPACE_EXTS = frozenset({".gdoc", ".gsheet", ".gslides"})
DOC_LANGUAGES = frozenset({*DOC_LANGUAGE_BY_EXT.values(), "media", "image", "google_workspace"})
# JSON chỉ là code khi là cấu hình/manifest: JSON dữ liệu (fixture, dataset) làm phình đồ thị (graphify #1224).
_CONFIG_JSON_PREFIXES = ("tsconfig", "jsconfig")
# Tệp cấu hình chỉ vào graph khi bật "Tệp cấu hình" trong Tuỳ chọn index (W2), để index mặc định giữ nguyên kết quả.
CONFIG_LANGUAGES = frozenset({"json", "yaml", "package_manifest", "mcp_config"})
MAX_MEDIA_BYTES = 500_000_000
_TEST_DIRS = frozenset({
    "test", "tests", "__tests__", "integration_test",
    "spec", "specs", "e2e", "snapshots", "__snapshots__",
    "eval", "evals", "conformance", "fixtures", "__fixtures__", "__mocks__",
})
_TEST_EXACT_NAMES = frozenset({
    "test.js", "test.ts", "test.mjs", "test.cjs", "test.py", "test.rs", "tests.rs", "tests.py",
})
_TEST_SUFFIXES = (
    "_test.dart", "_test.py", ".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx",
    ".test.mts", ".spec.mts", ".test.mjs", ".spec.mjs", ".test.cjs", ".spec.cjs",
    ".test.js", ".spec.js", ".test.jsx", ".spec.jsx",
    ".stories.tsx", ".stories.ts", ".stories.jsx", ".stories.js",
    "_test.go", "Test.java", "Tests.java", "Test.cs", "Tests.cs",
    "_spec.rb", "_test.rb", "Test.kt", "Tests.kt", "_test.rs", "_tests.rs",
    "Test.php", "Tests.swift",
)
_C_LIKE_INC_RE = re.compile(rb"(?m)^\s*#\s*(?:include|define|ifdef|ifndef|if|endif|pragma)\b|/\*|\b(?:static|extern|typedef|struct|const|inline)\s+")
_PASCAL_INC_RE = re.compile(rb"(?i)\b(?:unit|program|interface|implementation|procedure|function|begin|end\.)\b|\{\$\w+")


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


def _classify_inc_language(rel_path: str, root: Path | None) -> str:
    """Phân biệt `.inc`: trong cây C/C++ (hoặc có chỉ thị tiền xử lý `#include`/`#define`) là C/C++, không phải Pascal."""
    if root is None:
        return "pascal"
    path = Path(root) / rel_path
    try:
        head = path.read_bytes()[:4096]
    except OSError:
        head = b""
    if head and _PASCAL_INC_RE.search(head) and not _C_LIKE_INC_RE.search(head):
        return "pascal"
    has_c_syntax = bool(head and _C_LIKE_INC_RE.search(head))
    parent = path.parent
    has_c_sib = has_cpp_sib = has_pas_sib = False
    try:
        with os.scandir(parent) as it:
            for i, entry in enumerate(it):
                if i >= 64:
                    break
                low = entry.name.lower()
                if low.endswith((".pas", ".pp", ".dpr", ".dpk", ".lpr")):
                    has_pas_sib = True
                elif low.endswith((".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx")):
                    has_cpp_sib = True
                elif low.endswith((".c", ".h")):
                    has_c_sib = True
    except OSError:
        pass
    if has_pas_sib and not has_c_syntax:
        return "pascal"
    if has_cpp_sib:
        return "cpp"
    if has_c_sib or has_c_syntax:
        return "c"
    return "pascal"


def language_of(rel_path: str, root: Path | None = None, language_map: dict[str, str] | None = None) -> str | None:
    """Ngôn ngữ code của tệp, None nếu không phải code. `root` cho phép graphify đọc đầu tệp để phân biệt (.h, .m, .inc)."""
    ext = os.path.splitext(rel_path)[1].lower()
    if language_map and ext in language_map:
        return language_map[ext]
    if ext == ".inc":
        return _classify_inc_language(rel_path, root)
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
    low_name = name.lower()
    if _TEST_DIRS & {p.lower() for p in parts[:-1]}:
        return True
    if low_name in _TEST_EXACT_NAMES:
        return True
    if name.endswith(_TEST_SUFFIXES):
        return True
    return low_name.startswith(("test_", "test-")) and low_name.endswith(
        (".py", ".sh", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")
    )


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


_RC_BOOL_VALUES = {
    "true": True, "1": True, "yes": True, "on": True,
    "false": False, "0": False, "no": False, "off": False,
}
_RC_LANGUAGE_ALIASES: dict[str, str] = {
    "php": ".php", "pascal": ".pas", "delphi": ".pas", "freepascal": ".pas",
    "sql": ".sql", "python": ".py", "javascript": ".js", "js": ".js",
    "typescript": ".ts", "ts": ".ts", "c": ".c", "cpp": ".cpp", "c++": ".cpp", "cxx": ".cpp",
    "objc": ".mm", "objective-c": ".mm", "objectivec": ".mm",
    "java": ".java", "kotlin": ".kt", "scala": ".scala", "groovy": ".groovy",
    "go": ".go", "golang": ".go", "rust": ".rs", "ruby": ".rb",
    "csharp": ".cs", "c#": ".cs", "swift": ".swift", "lua": ".lua", "zig": ".zig",
    "elixir": ".ex", "julia": ".jl", "dart": ".dart", "r": ".r", "fortran": ".f90",
    "shell": ".sh", "bash": ".sh", "sh": ".sh", "powershell": ".ps1",
    "verilog": ".v", "systemverilog": ".sv", "terraform": ".tf", "hcl": ".hcl",
    "ocaml": ".ml", "lisp": ".lisp", "commonlisp": ".lisp",
    "markdown": ".md", "json": ".json", "yaml": ".yaml", "html": ".html",
}


@dataclass(frozen=True)
class GraphifyRcConfig:
    """Đủ 5 khoá cấu hình đọc từ `<root>/.graphifyrc` (CH-07)."""

    languages: dict[str, str] = field(default_factory=dict)  # `.ext` -> tên ngôn ngữ đã giải
    raw_languages: dict[str, str] = field(default_factory=dict)  # `.ext` -> `.target_ext`
    viz_node_limit: int | None = None
    query_budget: int | None = None
    query_depth: int | None = None
    demote_docs: bool | None = None


def _parse_rc_int(key: str, val: str, line_num: int, *, minimum: int, maximum: int | None = None) -> int | None:
    try:
        parsed = int(val)
    except ValueError:
        logger.warning("Bỏ qua %s không hợp lệ ở .graphifyrc:%d (%r)", key, line_num, val)
        return None
    if parsed < minimum or (maximum is not None and parsed > maximum):
        logger.warning("Bỏ qua %s ngoài phạm vi ở .graphifyrc:%d (%r)", key, line_num, val)
        return None
    return parsed


def _parse_rc_language(key: str, val: str) -> tuple[str, str] | None:
    ext_part = key[len("language."):].strip().lower()
    if not ext_part or any(ch.isspace() for ch in ext_part):
        return None
    ext = ext_part if ext_part.startswith(".") else "." + ext_part
    target = val.lower() if val.startswith(".") else _RC_LANGUAGE_ALIASES.get(val.lower())
    return (ext, target) if target else None


def load_graphifyrc_config(root: Path) -> GraphifyRcConfig:
    """Đọc đủ 5 khoá `.graphifyrc` (`language.<ext>`, `viz_node_limit`, `query_budget`, `query_depth`, `demote_docs`).

    An toàn: từ chối symlink, đọc UTF-8 BOM (`utf-8-sig`), cảnh báo và bỏ qua dòng lỗi thay vì làm sập quét.
    Đồng bộ ánh xạ `language.<ext>` sang vendor qua `activate_language_overrides(root)`.
    """
    root = Path(root)
    raw_languages: dict[str, str] = dict(activate_language_overrides(root))
    rc_path = root / ".graphifyrc"
    viz_node_limit: int | None = None
    query_budget: int | None = None
    query_depth: int | None = None
    demote_docs: bool | None = None

    for line_num, raw_line in enumerate(_read_ignore_lines(rc_path), 1):
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = (part.strip() for part in line.split("=", 1))
        if key == "viz_node_limit":
            if (parsed := _parse_rc_int(key, val, line_num, minimum=0)) is not None:
                viz_node_limit = parsed
        elif key == "query_budget":
            if (parsed := _parse_rc_int(key, val, line_num, minimum=1)) is not None:
                query_budget = parsed
        elif key == "query_depth":
            if (parsed := _parse_rc_int(key, val, line_num, minimum=1, maximum=6)) is not None:
                query_depth = parsed
        elif key in ("demote_docs", "query_demote_docs"):
            flag = _RC_BOOL_VALUES.get(val.lower())
            if flag is not None:
                demote_docs = flag
            else:
                logger.warning("Bỏ qua %s không hợp lệ ở .graphifyrc:%d (%r)", key, line_num, val)
        elif key.startswith("language.") and (mapped := _parse_rc_language(key, val)) is not None:
            raw_languages.setdefault(mapped[0], mapped[1])

    resolved_langs = {ext: lang for ext, target in raw_languages.items() if (lang := language_of("x" + target))}
    return GraphifyRcConfig(
        languages=resolved_langs,
        raw_languages=raw_languages,
        viz_node_limit=viz_node_limit,
        query_budget=query_budget,
        query_depth=query_depth,
        demote_docs=demote_docs,
    )


def _is_unc_path(raw: str) -> bool:
    return raw[:2] in ("\\\\", "//")


def _git_info_exclude_path(root: Path) -> Path | None:
    """Tìm `$GIT_DIR/info/exclude` an toàn (hỗ trợ worktree `gitdir:` + `commondir`, chặn UNC & symlink)."""
    try:
        dot_git = Path(root) / ".git"
        if dot_git.is_symlink():
            return None
        git_dir: Path | None = None
        if dot_git.is_dir():
            git_dir = dot_git
        elif dot_git.is_file():
            first = dot_git.read_text(encoding="utf-8", errors="ignore").splitlines()[0].strip()
            if not first.lower().startswith("gitdir:"):
                return None
            raw_gd = first.split(":", 1)[1].strip()
            if not raw_gd or _is_unc_path(raw_gd):
                return None
            gd = Path(raw_gd)
            if not gd.is_absolute():
                gd = (Path(root) / gd).resolve()
            git_dir = gd
            commondir = gd / "commondir"
            if commondir.is_file() and not commondir.is_symlink():
                raw_cd = commondir.read_text(encoding="utf-8", errors="ignore").strip()
                if raw_cd and not _is_unc_path(raw_cd):
                    cd = Path(raw_cd)
                    git_dir = cd if cd.is_absolute() else (gd / cd).resolve()
        if git_dir is None or git_dir.is_symlink():
            return None
        exclude_file = git_dir / "info" / "exclude"
        if exclude_file.is_symlink() or not exclude_file.is_file():
            return None
        return exclude_file
    except (OSError, IndexError):
        return None


def _read_ignore_lines(path: Path) -> list[str]:
    try:
        if path.is_symlink() or not path.is_file():
            return []
        return path.read_text(encoding="utf-8-sig", errors="replace").splitlines()
    except OSError:
        return []


def _load_ignore(directory: Path, *, no_gitignore: bool = False) -> pathspec.PathSpec | None:
    """Đọc `.gitignore` (trừ khi `no_gitignore=True`) và `.graphifyignore` trong thư mục hiện tại.

    `.graphifyignore` luôn được đọc sau `.gitignore` để mẫu riêng của đồ thị ghi đè theo thứ tự sau thắng.
    """
    names = (".graphifyignore",) if no_gitignore else (".gitignore", ".graphifyignore")
    lines: list[str] = []
    for name in names:
        lines.extend(_read_ignore_lines(directory / name))
    if not lines:
        return None
    return pathspec.PathSpec.from_lines("gitignore", lines)


def _load_git_info_exclude(root: Path) -> pathspec.PathSpec | None:
    exclude_file = _git_info_exclude_path(root)
    if exclude_file is None:
        return None
    lines = _read_ignore_lines(exclude_file)
    if not lines:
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
    """Đánh giá đầy đủ mọi tầng `.gitignore`/`.graphifyignore` từ ngoài vào trong để hỗ trợ `!negation` ở thư mục con."""
    ignored = False
    for base, spec, quick in rules:
        sub = rel[len(base) + 1:] if base else rel
        if quick is not None and not quick.search(sub):
            continue
        res = spec.check_file(sub)
        if res.include is True:
            ignored = True
        elif res.include is False:
            ignored = False
    return ignored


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


def _is_default_skipped_dir(name: str, rel_dir: str) -> bool:
    if name in _CONTEXT_SENSITIVE_SKIP_DIRS:
        # Cho phép thư mục mã nguồn/tài liệu thật nằm bên trong `src/build/`, `src/dist/`, `docs/.../build/`.
        if rel_dir:
            ancestors = {p.lower() for p in rel_dir.split("/") if p}
            if ancestors & _SOURCE_OR_DOC_ANCESTORS:
                return False
        return True
    return name in SKIP_DIRS or name.startswith(".")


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
    if not selected and _is_default_skipped_dir(name, rel_dir):
        return False
    if not selected and flutter_root and rel_dir == "" and name in FLUTTER_NATIVE_DIRS:
        return False
    if _ignored(rel + "/", rules):
        return False
    return subdir is None or selected


_HARD_BLOCKED_DOC_PREFIXES = (".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa")


def _is_blocked_sensitive(rel: str, language: str) -> bool:
    """Tầng 4 (CH-07): chặn tệp nhạy cảm ngay trong `discover()`.

    Tài liệu Markdown tường minh (`include_docs=True`, `language == "markdown"`) nằm ngoài thư mục khoá
    chuyên dụng (`_CREDENTIAL_STORE_DIRS`) và không mang tiền tố khoá/env vẫn được lập mục lục tiêu đề
    để UI `/section` trả bản đã che (`[redacted]`), còn đường AI/MCP (`SourcePolicy`) vẫn chặn `403
    protected_source` (quyết định re-review #52). Mọi tệp bí mật/cấu hình/văn bản khác bị chặn tuyệt đối.
    """
    p = Path(rel)
    if not _is_sensitive(p):
        return False
    if language == "markdown":
        parents_lower = {part.lower() for part in p.parts[:-1]}
        if not (parents_lower & _CREDENTIAL_STORE_DIRS) and not p.name.lower().startswith(_HARD_BLOCKED_DOC_PREFIXES):
            return False
    return True


def _is_case_insensitive_platform() -> bool:
    return os.name == "nt" or sys.platform == "darwin"


def normalize_include_globs(patterns: Iterable[str] | None) -> list[str]:
    """Chuẩn hoá danh sách `include_globs`: bỏ dòng trống, chú thích `#` và tiền tố phủ định `!`."""
    out: list[str] = []
    if not patterns:
        return out
    for raw in patterns:
        if not isinstance(raw, str):
            continue
        p = raw.strip()
        if not p or p.startswith("#") or p.startswith("!"):
            continue
        out.append(p)
    return out


def compile_include_spec(
    patterns: Iterable[str] | None,
    *,
    case_insensitive: bool | None = None,
) -> pathspec.PathSpec | None:
    cleaned = normalize_include_globs(patterns)
    if not cleaned:
        return None
    ci = _is_case_insensitive_platform() if case_insensitive is None else case_insensitive
    if ci:
        cleaned = [line.lower() for line in cleaned]
    return pathspec.PathSpec.from_lines("gitignore", cleaned)


def matches_include_spec(
    include_spec: pathspec.PathSpec | None,
    rel_path: str,
    *,
    case_insensitive: bool | None = None,
) -> bool:
    if include_spec is None:
        return True
    ci = _is_case_insensitive_platform() if case_insensitive is None else case_insensitive
    target = rel_path.lower() if ci else rel_path
    return include_spec.match_file(target)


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
    include_spec: pathspec.PathSpec | None = None,
    case_insensitive: bool = False,
) -> DiscoveredFile | None:
    language = _language(root, rel, include_docs, include_media, language_map, include_config, include_images)
    if not _inside_subdir(rel_dir, subdir) or language is None or entry.name.endswith(GENERATED_SUFFIXES):
        return None
    if _ignored(rel, rules):
        return None
    # Tầng 4 (CH-07): chặn tệp nhạy cảm ngay lúc discover() trước khi ghi vào graph.db.
    if _is_blocked_sensitive(rel, language):
        if skip_stats is not None:
            skip_stats["sensitive"] = skip_stats.get("sensitive", 0) + 1
        return None
    if not matches_include_spec(include_spec, rel, case_insensitive=case_insensitive):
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


def _entry_is_link_or_junction(entry: os.DirEntry[str]) -> bool:
    """Kiểm tra symlink/NTFS junction không tốn thêm syscall `CreateFileW` (tận dụng `WIN32_FIND_DATA` của `os.scandir`)."""
    try:
        if entry.is_symlink():
            return True
    except OSError:
        return True
    is_junc = getattr(entry, "is_junction", None)
    if callable(is_junc):
        try:
            if is_junc():
                return True
        except OSError:
            return True
    return False


def discover(root: Path, *, max_file_bytes: int = 2_000_000, subdir: str | None = None,
             exclude: list[str] | None = None, include_docs: bool = False,
             include_media: bool = False, language_map: dict[str, str] | None = None,
             include_config: bool = False, sources_dir: Path | None = None,
             unreadable: list[str] | None = None,
             skip_stats: dict[str, int] | None = None,
             include_images: bool = False,
             no_gitignore: bool = False,
             rc_out: dict[str, object] | None = None,
             include_globs: list[str] | None = None) -> Iterator[DiscoveredFile]:
    """`sources_dir`: nguồn tải từ URL (`<data_dir>/sources/<pid>/`), vào graph dưới dạng `sources/<tên>`.

    `include_images`: thêm ảnh cục bộ (`.png`, `.jpg`, …) dưới dạng nút tệp ngôn ngữ `image` mà không
    cần bật `include_media` (audio/video); `include_media=true` vẫn bao gồm ảnh như trước (E10).

    `no_gitignore`: bỏ qua `.gitignore` và `.git/info/exclude` (vẫn luôn áp dụng `.graphifyignore`,
    `exclude` và bộ lọc tệp nhạy cảm `_is_sensitive` — CH-07).

    `rc_out`: nếu truyền dict, nhận đủ 5 khoá cấu hình đã đọc từ `.graphifyrc`.

    `unreadable`: nếu truyền một list, đường dẫn tương đối của thư mục/tệp không đọc được (chmod 000,
    ổ đĩa rút…) được thêm vào đó thay vì bỏ qua im lặng (A1 F6) — index vẫn chạy tiếp.

    `skip_stats`: nếu truyền dict thì cộng dồn số tệp bị bỏ theo lý do (`bundle`, `dense`, `sensitive`) —
    kết quả job dùng để báo cho người dùng biết đã bỏ bao nhiêu tệp sinh tự động/nhạy cảm.
    """
    root = Path(root)
    found: list[DiscoveredFile] = []
    # Đọc đủ 5 khoá `.graphifyrc` và đồng bộ `language.<ext>` sang vendor extract().
    rc_cfg = load_graphifyrc_config(root)
    if rc_out is not None:
        rc_out.update({
            "languages": dict(rc_cfg.languages),
            "raw_languages": dict(rc_cfg.raw_languages),
            "viz_node_limit": rc_cfg.viz_node_limit,
            "query_budget": rc_cfg.query_budget,
            "query_depth": rc_cfg.query_depth,
            "demote_docs": rc_cfg.demote_docs,
        })
    resolved_lang_map = {**rc_cfg.languages, **(language_map or {})}
    flutter_root = is_flutter_project(root)
    case_insensitive = _is_case_insensitive_platform()
    include_spec = compile_include_spec(include_globs, case_insensitive=case_insensitive)
    base_rules: list[Rule] = []
    if not no_gitignore:
        git_exclude = _load_git_info_exclude(root)
        if git_exclude is not None:
            base_rules.append(("", git_exclude, _any_pattern(git_exclude)))
    if exclude:
        user_spec = pathspec.PathSpec.from_lines("gitignore", exclude)
        base_rules.append(("", user_spec, _any_pattern(user_spec)))

    def walk(directory: Path, rel_dir: str, rules: list[Rule]) -> None:
        spec = _load_ignore(directory, no_gitignore=no_gitignore)
        if spec is not None:
            rules = [*rules, (rel_dir, spec, _any_pattern(spec))]
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            if unreadable is not None and rel_dir:
                unreadable.append(rel_dir)
            return
        for entry in entries:
            if _entry_is_link_or_junction(entry) or "\\" in entry.name:
                continue  # không theo symlink/junction (tránh vòng lặp và đọc ngoài project); tên có \ vi phạm RB3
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
                    include_spec=include_spec, case_insensitive=case_insensitive,
                )
                if item is not None:
                    found.append(item)

    walk(root, "", base_rules)
    if sources_dir is not None:
        found += _discover_sources(
            Path(sources_dir), root, base_rules, max_file_bytes,
            include_spec=include_spec, case_insensitive=case_insensitive,
        )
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


def _discover_sources(
    directory: Path,
    root: Path,
    rules: list[Rule],
    max_file_bytes: int,
    *,
    include_spec: pathspec.PathSpec | None = None,
    case_insensitive: bool = False,
) -> list[DiscoveredFile]:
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
        if not matches_include_spec(include_spec, rel, case_insensitive=case_insensitive):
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
    include_globs: list[str] | None = None,
    max_file_bytes: int = 50_000_000,
) -> list[str]:
    """Liệt kê tệp `.sqlite`/`.sqlite3`/`.db` thật (kiểm magic bytes) trong dự án, bỏ `.nexgraph/` và symlink."""
    root = Path(root)
    flutter_root = is_flutter_project(root)
    case_insensitive = _is_case_insensitive_platform()
    include_spec = compile_include_spec(include_globs, case_insensitive=case_insensitive)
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
            if _entry_is_link_or_junction(entry) or "\\" in entry.name:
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
                if not matches_include_spec(include_spec, rel, case_insensitive=case_insensitive):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if 100 <= st.st_size <= max_file_bytes and _is_sqlite_file(Path(entry.path)):
                    found.append(rel)

    walk(root, "", base_rules)
    return sorted(found)
