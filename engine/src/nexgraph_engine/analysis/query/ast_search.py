"""Tìm kiếm theo cấu trúc AST bằng ast-grep (`ast_grep_py`, chỉ đọc `find_all`).

Chỉ tìm trong các tệp thuộc đồ thị (nút FILE) và tôn trọng `SourcePolicy` khi được truyền.
Quy đổi vị trí: `range()` của thư viện dùng dòng/cột 0-based và đầu mút cuối là độc quyền
(end-exclusive), nên đầu ra cộng 1 cho cả start lẫn end để thành 1-based như hợp đồng.

Thư viện 0.51.x ném panic (không bắt bằng `except Exception`) khi nhận tên ngôn ngữ lạ,
nên ngôn ngữ truyền vào luôn được chuẩn hoá rồi đối chiếu với danh sách đã kiểm chứng hỗ trợ;
đuôi tệp/ngôn ngữ đồ thị ngoài danh sách thì bỏ qua tệp đó. Pattern rỗng (hoặc matcher bị thư
viện từ chối) ném `ValueError`; pattern sai cú pháp cấu trúc khác được thư viện coi là không
khớp (0 kết quả) thay vì lỗi. Thiếu gói `ast_grep_py` ném `RuntimeError` để route map 503.
"""
from __future__ import annotations

import time
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.analysis.query.project_files import read_source_text
from nexgraph_engine.analysis.query.source_policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

_SgRoot: Any = None
try:
    from ast_grep_py import SgRoot as _SgRootImported

    _SgRoot = _SgRootImported
except Exception:  # pragma: no cover - môi trường thiếu gói: báo RuntimeError khi gọi
    _SgRoot = None

# Ngôn ngữ đã kiểm chứng `SgRoot(code, lang)` chạy được ở ast-grep-py 0.51.3. Không thêm
# tên chưa kiểm chứng: tên lạ khiến tiến trình Rust panic thay vì ném lỗi Python thường.
SUPPORTED_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "ruby", "html", "json", "yaml", "kotlin", "swift",
    "scala", "lua", "css", "bash",
})

_LANG_ALIASES = {
    "py": "python", "ts": "typescript", "js": "javascript", "rs": "rust", "golang": "go",
    "c_sharp": "csharp", "c#": "csharp", "cs": "csharp", "cxx": "cpp", "c++": "cpp",
    "yml": "yaml", "htm": "html", "sh": "bash", "shell": "bash",
}

_EXT_TO_LANG = {
    ".py": "python",
    ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".jsx": "jsx",
    ".java": "java", ".go": "go", ".rs": "rust", ".php": "php", ".cs": "csharp",
    ".dart": "dart", ".c": "c", ".h": "c",
    ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp",
    ".rb": "ruby", ".html": "html", ".htm": "html", ".json": "json",
    ".yaml": "yaml", ".yml": "yaml", ".kt": "kotlin", ".kts": "kotlin",
    ".swift": "swift", ".scala": "scala", ".sc": "scala", ".lua": "lua",
    ".css": "css", ".sh": "bash", ".bash": "bash",
}

# Ngôn ngữ của đồ thị (discovery/extractor) -> tên ast-grep. Chỉ gồm giá trị đã hỗ trợ;
# đuôi tệp vẫn thắng mapping này (vd `.tsx` trong đồ thị là "typescript" nhưng cần "tsx").
_GRAPH_LANG_TO_AST = {
    "python": "python", "typescript": "typescript", "javascript": "javascript",
    "csharp": "csharp", "go": "go", "java": "java", "rust": "rust", "php": "php",
    "dart": "dart", "c": "c", "cpp": "cpp", "ruby": "ruby", "kotlin": "kotlin",
    "swift": "swift", "scala": "scala", "lua": "lua", "bash": "bash", "html": "html",
    "json": "json", "yaml": "yaml", "css": "css",
}

MAX_TEXT_CHARS = 500


def normalize_lang(lang: str) -> str:
    """Chuẩn hoá tên ngôn ngữ người dùng truyền; `ValueError` khi không hỗ trợ."""
    key = _LANG_ALIASES.get(lang.strip().lower(), lang.strip().lower())
    if key not in SUPPORTED_LANGS:
        raise ValueError(
            f"Ngôn ngữ ast-grep không hỗ trợ: {lang!r} "
            f"(hỗ trợ: {', '.join(sorted(SUPPORTED_LANGS))})")
    return key


def lang_for_path(rel_path: str, graph_language: str | None = None,
                  explicit: str | None = None) -> str | None:
    """Ngôn ngữ ast-grep cho một tệp: tường minh thắng, rồi đuôi tệp, rồi ngôn ngữ đồ thị."""
    if explicit:
        return normalize_lang(explicit)
    lang = _EXT_TO_LANG.get(PurePosixPath(rel_path).suffix.lower())
    if lang is not None:
        return lang
    if graph_language:
        return _GRAPH_LANG_TO_AST.get(graph_language.strip().lower())
    return None


def find_in_text(code: str, pattern: str, lang: str) -> list[dict]:
    """Chạy một pattern trên một đoạn mã: trả vị trí 1-based (end exclusive) + text cắt 500 ký tự."""
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
    try:
        nodes = list(_SgRoot(code, lang).root().find_all({"rule": {"pattern": pattern}}))
    except RuntimeError as exc:
        raise ValueError(f"Pattern ast-grep không hợp lệ cho {lang}: {exc}") from exc
    out: list[dict] = []
    for node in nodes:
        rng = node.range()
        out.append({
            "line": rng.start.line + 1,
            "column": rng.start.column + 1,
            "end_line": rng.end.line + 1,
            "end_column": rng.end.column + 1,
            "text": node.text()[:MAX_TEXT_CHARS],
        })
    return out


def ast_search(store: GraphStore, root: Path, pattern: str, *, lang: str | None = None,
               limit: int = 200, timeout_s: float = 5.0,
               source: SourcePolicy | None = None) -> dict:
    """Tìm pattern AST trong các tệp thuộc đồ thị.

    Trả `{matches, truncated, lang, elapsed_s}`; dừng khi đủ `limit` kết quả hoặc quá
    deadline đơn điệu (`truncated=True`). Kết quả sắp theo (file, line, column).
    """
    started = time.monotonic()
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")
    if not pattern or not pattern.strip():
        raise ValueError("pattern ast-grep rỗng")
    explicit = normalize_lang(lang) if lang else None
    limit = max(1, min(int(limit), 1000))
    deadline = started + max(0.0, min(float(timeout_s), 30.0))
    root = Path(root)

    graph_lang: dict[str, str | None] = {}
    for node in store.all_nodes({NodeKind.FILE}):
        if node.file and node.file != EXTERNAL_FILE:
            graph_lang.setdefault(node.file, getattr(node, "language", None))

    matches: list[dict] = []
    truncated = False
    for rel in sorted(graph_lang):
        # `>=`: timeout_s=0 hết hạn ngay cả khi đồng hồ chưa nhích tick nào (Windows).
        if time.monotonic() >= deadline:
            truncated = True
            break
        use_lang = lang_for_path(rel, graph_lang[rel], explicit)
        if use_lang is None:
            continue
        if source is not None:
            code = model_ast_text(source, rel)
            if code is None:
                continue
        else:
            path = _candidate_path(root, rel)
            try:
                if path is None or path.stat().st_size > MAX_MODEL_SOURCE_BYTES:
                    continue
                code = path.read_text("utf-8", errors="replace")
            except OSError:
                continue
        for hit in find_in_text(code, pattern, use_lang):
            matches.append({"file": rel, **hit})
            if len(matches) >= limit:
                truncated = True
                break
        if truncated:
            break

    matches.sort(key=lambda m: (m["file"], m["line"], m["column"]))
    return {
        "matches": matches,
        "truncated": truncated,
        "lang": explicit,
        "elapsed_s": time.monotonic() - started,
    }


def model_ast_text(source: SourcePolicy, rel: str) -> str | None:
    """Chỉ khớp trên bản đã kiểm handle và che dữ liệu như grep, giữ xuống dòng như read_text."""
    try:
        text = read_source_text(source, rel, source.resolve(rel))
    except ApiError:
        return None
    return text.replace("\r\n", "\n").replace("\r", "\n") if text is not None else None


def _candidate_path(root: Path, rel: str) -> Path | None:
    pure = PurePosixPath(rel)
    if pure.is_absolute() or ".." in pure.parts or "\\" in rel:
        return None
    try:
        path = (root / rel).resolve()
        if not path.is_relative_to(root.resolve()):
            return None
    except (OSError, RuntimeError):
        return None
    return path if path.is_file() else None
