"""5-pass offline Dead Code detector on NexGraph SQLite graph (W2.4 / M4 G035 F09).

Pass 1: Callable symbols (`function`, `method`) with 0 incoming `CALLS` edges.
Pass 2: Exclude tests, entrypoints, constructors, lifecycle hooks, route/event/DI decorators, flow entries, generated code.
Pass 3: Exclude public exports, cross-file referenced/imported symbols, reflection & dynamic dispatch.
Pass 4: Exclude `INHERITS` method overrides.
Pass 5: Exclude `IMPLEMENTS` interface/protocol implementations & standard builtins/callbacks.

Returns both backward-compatible keys (`items`, `total`, `scanned_symbols`, `filtered_out`)
and M4 F09 keys (`candidates`, `exempted` with `exemption_reason`/`exempt_reason`, `cloneClusters`, `mode`).
"""
from __future__ import annotations

import logging
import posixpath
import re
import sqlite3
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.clones import detect_ast_clones_report
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text

logger = logging.getLogger(__name__)

_MAX_SCAN_FILE_BYTES = 1024 * 1024

_ENTRYPOINT_NAMES = frozenset({
    "main", "__main__", "app", "cli", "run", "start", "serve", "bootstrap",
    "setup", "teardown", "setUp", "tearDown", "init", "dispose", "build",
    "ngOnInit", "ngOnDestroy", "ngOnChanges", "initState", "didUpdateWidget",
    "didChangeDependencies", "createState", "componentDidMount", "componentWillUnmount",
    "render", "default", "handler", "lambda_handler", "middleware", "register",
    # Pydantic v2 & Next.js lifecycle/metadata hooks
    "settings_customise_sources", "model_post_init", "__pydantic_init_subclass__",
    "__get_pydantic_core_schema__", "__get_pydantic_json_schema__",
    "generateStaticParams", "generateMetadata", "generateViewport",
    "generateImageMetadata", "generateSitemaps", "getStaticProps",
    "getStaticPaths", "getServerSideProps", "onRequestError",
})

_CONSTRUCTOR_NAMES = frozenset({"__init__", "__new__", "constructor", "new", "__post_init__"})

_BUILTIN_OR_CALLBACK_NAMES = frozenset({
    "toString", "valueOf", "toJSON", "fromJson", "toJson", "toMap", "fromMap",
    "hashCode", "equals", "compareTo", "clone", "close", "flush", "copyWith",
    "__repr__", "__str__", "__eq__", "__hash__", "__lt__", "__le__", "__gt__", "__ge__",
    "__len__", "__iter__", "__next__", "__getitem__", "__setitem__", "__delitem__",
    "__contains__", "__enter__", "__exit__", "__call__", "__getattr__", "__setattr__",
    "__aenter__", "__aexit__", "__aiter__", "__anext__",
})

_RUST_STD_TRAIT_METHODS = frozenset({
    "fmt", "default", "from", "try_from", "into", "try_into", "drop",
    "deref", "deref_mut", "as_ref", "as_mut", "borrow", "borrow_mut",
    "index", "index_mut", "eq", "ne", "cmp", "partial_cmp", "hash",
    "clone", "clone_from", "serialize", "deserialize", "poll", "next",
    "size_hint", "into_iter", "from_iter", "from_str", "extend",
    "write_str", "write_char", "add", "sub", "mul", "div", "rem", "neg",
    "not", "bitand", "bitor", "bitxor", "shl", "shr", "read", "write",
    "flush", "seek", "source", "description", "cause", "provide",
    "call", "call_mut", "call_once", "visit_str", "visit_map", "visit_seq",
    "expecting", "deserialize_any",
})

_NEXT_HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
_NEXT_ROUTE_BASENAMES = frozenset({"route.ts", "route.tsx", "route.js", "route.jsx", "route.mjs", "route.cjs"})
_NEXT_SPECIAL_STEMS = frozenset({
    "layout", "page", "loading", "error", "global-error", "not-found",
    "template", "default", "middleware", "instrumentation", "opengraph-image",
    "twitter-image", "icon", "apple-icon", "sitemap", "robots", "manifest",
})
_MIGRATION_PATH_RE = re.compile(r"(?:^|/)(?:alembic|migrations?)/", re.IGNORECASE)
_DTS_SUFFIXES = (".d.ts", ".d.mts", ".d.cts")
_NON_CODE_SCAN_EXTS = frozenset({
    ".md", ".mdx", ".txt", ".rst", ".json", ".jsonc", ".yaml", ".yml", ".toml",
    ".ini", ".cfg", ".xml", ".svg", ".html", ".htm", ".css", ".scss", ".less",
    ".sql", ".lock", ".csv", ".tsv", ".env",
})

_ROUTE_OR_FRAMEWORK_RE = re.compile(
    r"@(?:app\.|router\.|bp\.|blueprint\.|cli\.|click\.|typer\.|"
    r"Get|Post|Put|Delete|Patch|Options|Head|All|"
    r"Controller|Injectable|Module|Guard|UseGuards|Interceptor|Pipe|Filter|EventListener|"
    r"OnEvent|Cron|Scheduled|Subscribe|Bean|Service|Component|Repository|RestController|"
    r"RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|"
    r"field_validator|model_validator|field_serializer|model_serializer|"
    r"validator|root_validator|computed_field|field_wrap_validator)\b"
    r"|#\[(?:actix_web|get|post|put|delete)\b",
    re.IGNORECASE,
)

_TEST_DECORATOR_RE = re.compile(r"@pytest\.|@fixture\b|#\[test\b", re.IGNORECASE)

_DECORATOR_RE = re.compile(
    r"@(?:app\.|router\.|bp\.|blueprint\.|cli\.|click\.|typer\.|"
    r"Get|Post|Put|Delete|Patch|Options|Head|All|"
    r"Controller|Injectable|Module|Guard|UseGuards|Interceptor|Pipe|Filter|EventListener|"
    r"OnEvent|Cron|Scheduled|Subscribe|pytest\.|fixture|property|staticmethod|classmethod|"
    r"abstractmethod|override|Override|Bean|Service|Component|Repository|RestController|"
    r"RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|"
    r"field_validator|model_validator|field_serializer|model_serializer|"
    r"validator|root_validator|computed_field|field_wrap_validator)\b"
    r"|#\[(?:test|tokio::main|actix_web|get|post|put|delete)\b",
    re.IGNORECASE,
)

_REFLECTION_MARKER_RE = re.compile(
    r"(?:reflect|reflection|Reflect\.metadata|@Reflect|@Expose|@Callable|"
    r"getattr|getMethod|GetMethod|Class\.forName|dynamic[_ ]dispatch)",
    re.IGNORECASE,
)

_CALLBACK_MARKER_RE = re.compile(
    r"(?:@callback|@OnEvent|@EventListener|@Subscribe|callback)",
    re.IGNORECASE,
)

_GENERATED_PATH_RE = re.compile(
    r"(?:\.(?:g|freezed|gr|pb|generated)\.dart|\.pb\.go|_pb2(?:_grpc)?\.py|"
    r"\.(?:generated|gen)\.[^/]+$|(?:^|/)(?:generated|__generated__)/)",
    re.IGNORECASE,
)
_GENERATED_DOC_RE = re.compile(r"(?:@generated\b|do\s+not\s+edit|auto-?generated)", re.IGNORECASE)

_BARREL_FILENAMES = frozenset({
    "__init__.py", "index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs",
    "lib.rs", "mod.rs", "exports.ts", "exports.js",
})

_TEST_PATH_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|spec|specs)/|(?:_test|\.test|\.spec)\.[^/]+$|(?:^|/)test_[^/]+\.py$",
    re.IGNORECASE,
)

_REFLECTION_CALL_RE = re.compile(
    r"""(?:getattr|hasattr|setattr|getMethod|GetMethod|getDeclaredMethod|__import__)\s*\([^)]*?['"]([A-Za-z_][A-Za-z0-9_]*)['"]"""
    r"""|(?:globals|locals|window|globalThis)\s*(?:\(\))?\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]"""
)
_ALL_EXPORT_RE = re.compile(r"__all__\s*(?:[+:]?=\s*|\.extend\(\s*)[\[(]([^\])]+)[\])]", re.DOTALL)
_STRING_IDENT_RE = re.compile(r"""['"]([A-Za-z_][A-Za-z0-9_]*)['"]""")
_DECL_LINE_RE = re.compile(
    r"^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?"
    r"(?:(?:public|private|protected|internal|open|final|abstract|override|virtual|"
    r"static|inline|extern|unsafe|const|async|suspend|pub(?:\([^)]*\))?)\s+)*"
    r"(?:def|function\*?|func|fn|class|interface|type|struct|enum|trait|protocol)\s+"
)
_JS_FN_VAR_DECL_RE = re.compile(
    r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*"
    r"(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>)"
)
_CLASS_METHOD_DECL_RE = re.compile(
    r"^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*"
    r"(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{"
)
_PRIVATE_CALLBACK_REF_RE = re.compile(
    r"(?:[=:,(\[]\s*|lambda\b[^:]*:\s*)(_[A-Za-z0-9_]{2,})\b"
)
_ES_PRIVATE_REF_RE = re.compile(r"(?<=\.)(#[A-Za-z_][A-Za-z0-9_]*)\b")


def _is_virtual_path(rel_path: str) -> bool:
    return rel_path == EXTERNAL_FILE or "://" in rel_path


def _is_declaration_file(rel_path: str) -> bool:
    return rel_path.lower().endswith(_DTS_SUFFIXES)


def _is_nextjs_convention(label: str, rel_path: str) -> bool:
    base = posixpath.basename(rel_path).lower()
    if base in _NEXT_ROUTE_BASENAMES and label in _NEXT_HTTP_METHODS:
        return True
    stem, ext = posixpath.splitext(base)
    if ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs") and stem in _NEXT_SPECIAL_STEMS:
        # Next.js App/Pages Router convention files (`app/**/layout.tsx`, `app/**/page.tsx`, `middleware.ts`, etc.)
        norm = f"/{rel_path.lower()}"
        if stem in ("middleware", "instrumentation") or "/app/" in norm or "/pages/" in norm or "/src/app/" in norm:
            return True
    return False


def _is_test_path(rel_path: str) -> bool:
    return bool(_TEST_PATH_RE.search(rel_path))


def _is_generated(rel_path: str, sig: str, doc: str) -> bool:
    return bool(
        _GENERATED_PATH_RE.search(rel_path)
        or _GENERATED_DOC_RE.search(sig)
        or _GENERATED_DOC_RE.search(doc)
    )


def _is_entry_or_hook(label: str, sig: str, doc: str, class_name: str | None) -> bool:
    if label in _ENTRYPOINT_NAMES or label in _CONSTRUCTOR_NAMES:
        return True
    if class_name and label == class_name:
        return True
    if label.startswith(("test_", "Test")) or label.endswith("Test"):
        return True
    return bool(_DECORATOR_RE.search(sig) or _DECORATOR_RE.search(doc))


def _is_exported(label: str, kind: str, rel_path: str, sig: str, cross_file_referenced: bool) -> bool:
    if cross_file_referenced:
        return True
    if re.search(r"\bexport\s+", sig) or re.search(r"\bpub(?:\([^)]*\))?\s+", sig):
        return True
    base = posixpath.basename(rel_path)
    if base in _BARREL_FILENAMES and not label.startswith("_"):
        return True
    return bool(kind == "function" and re.search(r"\bpublic\s+", sig))


def _is_builtin_or_callback(label: str) -> bool:
    if label in _BUILTIN_OR_CALLBACK_NAMES:
        return True
    if label.startswith("__") and label.endswith("__"):
        return True
    return label.startswith(("visit_", "on_", "handle_"))


def _read_scan_file_text(
    resolved_root: Path,
    rel: str,
    source: SourcePolicy | None,
    *,
    verified_dirs: set[Path] | None = None,
) -> tuple[str | None, dict[str, Any] | None, dict[str, Any] | None]:
    try:
        if source is not None:
            path = source.resolve(rel)
            if not path.is_file():
                logger.warning("Bỏ qua tệp không tồn tại khi quét dead_code: %s", rel)
                return (
                    None,
                    {"file": rel, "reason": "file_not_found", "stage": "dead_code"},
                    {"code": "file_read_error", "file": rel, "reason": "file_not_found", "message": f"Không tìm thấy tệp khi quét dead_code: {rel}"},
                )
            if path.stat().st_size > _MAX_SCAN_FILE_BYTES:
                logger.warning("Bỏ qua tệp quá lớn (>%dB) khi quét dead_code: %s", _MAX_SCAN_FILE_BYTES, rel)
                return (
                    None,
                    {"file": rel, "reason": "file_too_large", "stage": "dead_code"},
                    {"code": "file_read_error", "file": rel, "reason": "file_too_large", "message": f"Tệp vượt quá giới hạn kích thước khi quét dead_code: {rel}"},
                )
            return source.read(rel, path).decode("utf-8-sig", errors="replace"), None, None
        _, text = read_contained_text(
            resolved_root,
            rel,
            max_bytes=_MAX_SCAN_FILE_BYTES,
            canonical_root=resolved_root,
            verified_dirs=verified_dirs,
        )
        return text, None, None
    except ApiError as exc:
        if exc.code == "protected_source":
            return None, None, None
        logger.warning("Không đọc được tệp khi quét dead_code %s (%s): %s", rel, exc.code, exc.message)
        return (
            None,
            {"file": rel, "reason": exc.code, "stage": "dead_code"},
            {"code": "file_read_error", "file": rel, "reason": exc.code, "message": f"Không đọc được tệp khi quét dead_code: {rel} ({exc.code})"},
        )
    except FileTooLargeError:
        logger.warning("Bỏ qua tệp quá lớn (>%dB) khi quét dead_code: %s", _MAX_SCAN_FILE_BYTES, rel)
        return (
            None,
            {"file": rel, "reason": "file_too_large", "stage": "dead_code"},
            {"code": "file_read_error", "file": rel, "reason": "file_too_large", "message": f"Tệp vượt quá giới hạn kích thước khi quét dead_code: {rel}"},
        )
    except FileNotFoundError:
        logger.warning("Bỏ qua tệp không tồn tại khi quét dead_code: %s", rel)
        return (
            None,
            {"file": rel, "reason": "file_not_found", "stage": "dead_code"},
            {"code": "file_read_error", "file": rel, "reason": "file_not_found", "message": f"Không tìm thấy tệp khi quét dead_code: {rel}"},
        )
    except (UnsafeProjectPathError, OSError, Exception) as exc:
        logger.warning("Không đọc được tệp khi quét dead_code %s: %s", rel, exc, exc_info=True)
        reason = type(exc).__name__
        return (
            None,
            {"file": rel, "reason": reason, "stage": "dead_code"},
            {"code": "file_read_error", "file": rel, "reason": reason, "message": f"Không đọc được tệp khi quét dead_code: {rel} ({reason})"},
        )


def _extract_callback_refs_from_text(
    rel: str,
    text: str,
    referenced_locs: dict[str, set[tuple[str, int]]],
    private_callback_locs: dict[str, set[tuple[str, int]]],
) -> None:
    """Thu thập vị trí tham chiếu callback/giá trị và `#private` trên từng dòng không phải khai báo."""
    for lineno, line in enumerate(text.splitlines(), start=1):
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", "//", "/*", "*")):
            continue
        if _DECL_LINE_RE.match(stripped):
            continue
        skip_self_name: str | None = None
        m_var = _JS_FN_VAR_DECL_RE.match(stripped)
        if m_var is not None:
            skip_self_name = m_var.group(1)
        else:
            m_meth = _CLASS_METHOD_DECL_RE.match(stripped)
            if m_meth is not None:
                skip_self_name = m_meth.group(1)

        if any(ch in stripped for ch in ("(", "[", "{", "=", ":")):
            for ident in re.findall(r"\b([A-Za-z_][A-Za-z0-9_]{2,})\b", stripped):
                if ident != skip_self_name:
                    referenced_locs.setdefault(ident, set()).add((rel, lineno))
            for m_priv in _PRIVATE_CALLBACK_REF_RE.finditer(stripped):
                pname = m_priv.group(1)
                if pname != skip_self_name:
                    private_callback_locs.setdefault(pname, set()).add((rel, lineno))
        if ".#" in stripped:
            for priv_ident in _ES_PRIVATE_REF_RE.findall(stripped):
                if priv_ident != skip_self_name:
                    referenced_locs.setdefault(priv_ident, set()).add((rel, lineno))


def _scan_disk_dynamic_symbols(
    root: Path | None,
    files: set[str],
    source: SourcePolicy | None,
    keep_file: Callable[[str], bool] | None,
    *,
    file_texts: dict[str, str] | None = None,
) -> tuple[
    set[str],
    set[str],
    dict[str, set[tuple[str, int]]],
    dict[str, set[tuple[str, int]]],
    dict[str, list[str]],
    list[dict[str, Any]],
    list[dict[str, Any]],
]:
    """Quét an toàn trên đĩa để phát hiện reflection (`getattr`/string lookup), `__all__`, decorator và callback ref."""
    if root is None or not files:
        return set(), set(), {}, {}, {}, [], []
    resolved_root = Path(root).resolve()
    verified_dirs: set[Path] = set()
    reflection_names: set[str] = set()
    all_exported_names: set[str] = set()
    referenced_locs: dict[str, set[tuple[str, int]]] = {}
    private_callback_locs: dict[str, set[tuple[str, int]]] = {}
    file_lines: dict[str, list[str]] = {}
    warnings: list[dict[str, Any]] = []
    skipped_files: list[dict[str, Any]] = []

    for rel in sorted(files):
        if (
            _is_virtual_path(rel)
            or _is_test_path(rel)
            or posixpath.splitext(rel)[1].lower() in _NON_CODE_SCAN_EXTS
            or (source is not None and not source.allows(rel))
            or (keep_file is not None and not keep_file(rel))
        ):
            continue
        text: str | None
        if file_texts is not None and rel in file_texts:
            text, skip_info, warn_info = file_texts[rel], None, None
        else:
            text, skip_info, warn_info = _read_scan_file_text(
                resolved_root, rel, source, verified_dirs=verified_dirs,
            )
        if text is None:
            if skip_info is not None:
                skipped_files.append(skip_info)
            if warn_info is not None:
                warnings.append(warn_info)
            continue
        file_lines[rel] = text.splitlines()
        for m in _REFLECTION_CALL_RE.finditer(text):
            name = m.group(1) or m.group(2)
            if name:
                reflection_names.add(name)
        for m in _ALL_EXPORT_RE.finditer(text):
            for s in _STRING_IDENT_RE.findall(m.group(1)):
                all_exported_names.add(s)
        _extract_callback_refs_from_text(rel, text, referenced_locs, private_callback_locs)

    return (
        reflection_names,
        all_exported_names,
        referenced_locs,
        private_callback_locs,
        file_lines,
        warnings,
        skipped_files,
    )


def _leading_decorators(file_lines: dict[str, list[str]], rel_path: str, ls: int | None) -> str:
    """Đọc các dòng decorator `@...` / `#[...]` ngay phía trên `ls` khi `chu_ky` đã bỏ decorator."""
    if not ls or ls <= 1:
        return ""
    lines = file_lines.get(rel_path)
    if not lines:
        return ""
    collected: list[str] = []
    idx = min(ls - 2, len(lines) - 1)
    steps = 0
    while idx >= 0 and steps < 8:
        cur = lines[idx].strip()
        if not cur:
            break
        if cur.startswith(("@", "#[")):
            collected.append(cur)
        elif collected or cur.startswith((")", "]", '"', "'")):
            # Decorator đa dòng (vd `@field_validator(\n "x",\n mode="before"\n)`)
            collected.append(cur)
        else:
            break
        idx -= 1
        steps += 1
    return "\n".join(reversed(collected))


def _has_external_disk_ref(
    locs: set[tuple[str, int]] | None,
    rel_path: str,
    ls: int | None,
) -> bool:
    if not locs:
        return False
    for r, ln in locs:
        if r != rel_path:
            return True
        if ls is None or ln != ls:
            return True
    return False


def _make_exempted_item(
    *,
    nid: str,
    label: str,
    qname: str,
    kind: str,
    rel_path: str,
    ls: int | None,
    le: int | None,
    reason: str,
    detail: str,
) -> dict[str, Any]:
    return {
        "node_id": nid,
        "label": label,
        "qualified_name": qname,
        "kind": kind,
        "file": rel_path,
        "line_start": ls,
        "line_end": le,
        "reason": reason,
        "exemption_reason": reason,
        "exempt_reason": reason,
        "detail": detail,
    }


def _classify_pass2_exemption(
    *,
    label: str,
    rel_path: str,
    sig_s: str,
    doc_s: str,
    owner_label: str | None,
    is_test: bool,
    is_handled: bool,
    is_flow_entry: bool,
    decorator_s: str = "",
) -> tuple[str, str] | None:
    if is_test or _is_test_path(rel_path) or label.startswith(("test_", "Test")) or label.endswith("Test"):
        return "test", "Ký hiệu hoặc tệp kiểm thử"
    if _TEST_DECORATOR_RE.search(sig_s) or _TEST_DECORATOR_RE.search(doc_s) or _TEST_DECORATOR_RE.search(decorator_s):
        return "test", "Decorator kiểm thử"
    if label == "<module_exports>" or _is_declaration_file(rel_path) or _is_generated(rel_path, sig_s, doc_s):
        return "generated", "Mã sinh tự động hoặc tệp khai báo kiểu"
    if (
        is_handled
        or _ROUTE_OR_FRAMEWORK_RE.search(sig_s)
        or _ROUTE_OR_FRAMEWORK_RE.search(doc_s)
        or _ROUTE_OR_FRAMEWORK_RE.search(decorator_s)
        or _is_nextjs_convention(label, rel_path)
    ):
        return "framework_route", "Route hoặc handler của framework"
    if label in ("upgrade", "downgrade") and _MIGRATION_PATH_RE.search(rel_path):
        return "entrypoint", "Hook migration cơ sở dữ liệu (Alembic/migration)"
    if is_flow_entry:
        return "entrypoint", "Điểm vào luồng thực thi (luong)"
    if label in _ENTRYPOINT_NAMES or label in _CONSTRUCTOR_NAMES or (owner_label and label == owner_label):
        return "entrypoint", "Entry point, constructor hoặc lifecycle hook"
    if _DECORATOR_RE.search(sig_s) or _DECORATOR_RE.search(doc_s) or _DECORATOR_RE.search(decorator_s):
        return "entrypoint", "Decorator framework/lifecycle"
    return None


def _classify_pass3_exemption(
    *,
    pk: int,
    label: str,
    kind: str,
    rel_path: str,
    ls: int | None,
    sig_s: str,
    doc_s: str,
    cross_ref_pks: set[int],
    any_ref_pks: set[int],
    unresolved_ref_names: set[str],
    reflection_names: set[str],
    all_exported_names: set[str],
    disk_ref_locs: dict[str, set[tuple[str, int]]],
    private_callback_locs: dict[str, set[tuple[str, int]]],
) -> tuple[str, str] | None:
    if label in reflection_names or _REFLECTION_MARKER_RE.search(sig_s) or _REFLECTION_MARKER_RE.search(doc_s):
        return "reflection", "Được truy cập qua reflection hoặc tên động"
    if label in unresolved_ref_names:
        return "dynamic_dispatch", "Tham chiếu động/chưa phân giải khớp tên ký hiệu"
    if _CALLBACK_MARKER_RE.search(sig_s) or _CALLBACK_MARKER_RE.search(doc_s):
        return "callback", "Callback hoặc listener đăng ký động"
    if label in all_exported_names:
        return "public_api", "Được xuất công khai qua __all__"
    if _is_exported(label, kind, rel_path, sig_s, pk in cross_ref_pks):
        return "public_api", "API công khai, export hoặc có tham chiếu liên tệp"
    if pk in any_ref_pks:
        return "callback", "Được truyền làm callback hoặc tham chiếu giá trị"
    if label.startswith("#"):
        if _has_external_disk_ref(disk_ref_locs.get(label), rel_path, ls):
            return "callback", "Thuộc tính/phương thức #private được tham chiếu trong lớp"
    elif label.startswith("_"):
        if _has_external_disk_ref(private_callback_locs.get(label), rel_path, ls):
            return "callback", "Hàm nội bộ được truyền làm callback/factory"
    elif _has_external_disk_ref(disk_ref_locs.get(label), rel_path, ls):
        return "callback", "Được truyền làm callback hoặc tham chiếu giá trị"
    return None


def _load_dead_code_graph_context(conn: sqlite3.Connection) -> dict[str, Any]:
    called_pks = {
        r[0]
        for r in conn.execute("SELECT DISTINCT ma_nut_dich FROM canh WHERE loai_canh = 'CALLS'")
    }
    handled_pks = {
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT ma_nut_nguon FROM canh WHERE loai_canh = 'HANDLES'"
            " UNION SELECT DISTINCT ma_nut_dich FROM canh WHERE loai_canh = 'HANDLES'"
        )
    }
    flow_entry_pks = {r[0] for r in conn.execute("SELECT DISTINCT ma_nut_vao FROM luong")}
    cross_ref_pks = {
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT c.ma_nut_dich FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('REFERENCES', 'IMPORTS', 'TESTED_BY')"
            " AND ns.ma_tep <> nd.ma_tep"
        )
    }
    any_ref_pks = {
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT ma_nut_dich FROM canh WHERE loai_canh IN ('REFERENCES', 'IMPORTS')"
        )
    }
    unresolved_ref_names: set[str] = set()
    query_warnings: list[dict[str, Any]] = []
    try:
        unresolved_ref_names = {
            str(r[0])
            for r in conn.execute("SELECT DISTINCT ten_tham_chieu FROM tham_chieu_chua_phan_giai")
            if r[0]
        }
    except sqlite3.Error as exc:
        logger.warning(
            "Không truy vấn được tham_chieu_chua_phan_giai khi phân tích dead_code: %s",
            exc,
            exc_info=True,
        )
        unresolved_ref_names = set()
        query_warnings.append({
            "code": "unresolved_refs_query_failed",
            "table": "tham_chieu_chua_phan_giai",
            "message": f"Không truy vấn được tham_chieu_chua_phan_giai ({type(exc).__name__})",
        })

    method_owner: dict[int, tuple[int, str]] = {}
    for owner_pk, owner_label, child_pk in conn.execute(
        "SELECT p.ma_nut, p.nhan, c.ma_nut_dich FROM canh c"
        " JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh IN ('CONTAINS', 'DEFINES')"
        " AND p.loai_nut IN ('class', 'mixin', 'widget', 'extension', 'enum', 'type')"
    ):
        method_owner[child_pk] = (owner_pk, owner_label)

    inherits_map: dict[int, set[int]] = {}
    for src_pk, dst_pk in conn.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'INHERITS'"):
        inherits_map.setdefault(src_pk, set()).add(dst_pk)

    implements_map: dict[int, set[int]] = {}
    for src_pk, dst_pk in conn.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'IMPLEMENTS'"):
        implements_map.setdefault(src_pk, set()).add(dst_pk)

    type_methods: dict[int, set[str]] = {}
    for owner_pk, method_label in conn.execute(
        "SELECT c.ma_nut_nguon, nd.nhan FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.loai_canh IN ('CONTAINS', 'DEFINES') AND nd.loai_nut IN ('method', 'function')"
    ):
        type_methods.setdefault(owner_pk, set()).add(method_label)

    external_type_pks = {
        r[0]
        for r in conn.execute(
            "SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?",
            (EXTERNAL_FILE,),
        )
    }
    project_files = {
        str(r[0])
        for r in conn.execute(
            "SELECT duong_dan_tuong_doi FROM tep"
            " WHERE duong_dan_tuong_doi <> ? AND duong_dan_tuong_doi NOT LIKE '%://%'",
            (EXTERNAL_FILE,),
        )
    }
    return {
        "called_pks": called_pks,
        "handled_pks": handled_pks,
        "flow_entry_pks": flow_entry_pks,
        "cross_ref_pks": cross_ref_pks,
        "any_ref_pks": any_ref_pks,
        "unresolved_ref_names": unresolved_ref_names,
        "method_owner": method_owner,
        "inherits_map": inherits_map,
        "implements_map": implements_map,
        "type_methods": type_methods,
        "external_type_pks": external_type_pks,
        "project_files": project_files,
        "warnings": query_warnings,
    }


def _matches_ancestor(
    owner_pk: int,
    label: str,
    graph_map: dict[int, set[int]],
    type_methods: dict[int, set[str]],
    external_type_pks: set[int],
) -> bool:
    visited: set[int] = set()
    stack = list(graph_map.get(owner_pk, ()))
    while stack:
        cur = stack.pop()
        if cur in visited:
            continue
        visited.add(cur)
        if label in type_methods.get(cur, ()):
            return True
        if cur in external_type_pks:
            return True
        stack.extend(graph_map.get(cur, ()))
    return False


def detect_dead_code(
    conn: sqlite3.Connection,
    *,
    limit: int = 200,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    mode: str = "full",
    include_exempted: bool = True,
    include_clones: bool = True,
    file_texts: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run the 5-pass offline dead-code filter over SQLite `nut` & `canh` (kèm exempted & AST clones)."""
    effective_keep: Callable[[str], bool] | None
    if source is not None and keep_file is not None:
        def _both_keep(rel: str) -> bool:
            return source.allows(rel) and keep_file(rel)

        effective_keep = _both_keep
    elif source is not None:
        effective_keep = source.allows
    else:
        effective_keep = keep_file

    all_callables = [
        row
        for row in conn.execute(
            "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.loai_nut,"
            " t.duong_dan_tuong_doi, n.dong_bat_dau, n.dong_ket_thuc,"
            " n.la_kiem_thu, n.chu_ky, n.tai_lieu"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut IN ('function', 'method')"
            " AND t.duong_dan_tuong_doi <> ? AND t.duong_dan_tuong_doi NOT LIKE '%://%'"
            " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
            (EXTERNAL_FILE,),
        ).fetchall()
        if effective_keep is None or effective_keep(str(row[5]))
    ]
    scanned = len(all_callables)
    filtered = {
        "tests_and_entrypoints": 0,
        "exported": 0,
        "overrides": 0,
        "implements_and_builtins": 0,
    }
    if scanned == 0:
        return {
            "items": [],
            "candidates": [],
            "exempted": [],
            "cloneClusters": [],
            "total": 0,
            "scanned_symbols": 0,
            "mode": mode,
            "filtered_out": filtered,
            "warnings": [],
            "scan_warnings": [],
            "skipped_files": [],
        }

    ctx = _load_dead_code_graph_context(conn)
    called_pks: set[int] = ctx["called_pks"]
    handled_pks: set[int] = ctx["handled_pks"]
    flow_entry_pks: set[int] = ctx["flow_entry_pks"]
    cross_ref_pks: set[int] = ctx["cross_ref_pks"]
    any_ref_pks: set[int] = ctx["any_ref_pks"]
    unresolved_ref_names: set[str] = ctx["unresolved_ref_names"]
    method_owner: dict[int, tuple[int, str]] = ctx["method_owner"]
    inherits_map: dict[int, set[int]] = ctx["inherits_map"]
    implements_map: dict[int, set[int]] = ctx["implements_map"]
    type_methods: dict[int, set[str]] = ctx["type_methods"]
    external_type_pks: set[int] = ctx["external_type_pks"]

    (
        reflection_names,
        all_exported_names,
        disk_ref_locs,
        private_callback_locs,
        file_lines,
        disk_warnings,
        disk_skipped,
    ) = _scan_disk_dynamic_symbols(
        root, ctx["project_files"], source, effective_keep, file_texts=file_texts,
    )

    items: list[dict[str, Any]] = []
    exempted_items: list[dict[str, Any]] = []

    for row in all_callables:
        pk, nid, label, qname, kind, rel_path, ls, le, is_test, sig, doc = row
        if pk in called_pks:
            continue

        sig_s = sig or ""
        doc_s = doc or ""
        decorator_s = _leading_decorators(file_lines, rel_path, ls)
        owner_info = method_owner.get(pk)
        owner_pk = owner_info[0] if owner_info else None
        owner_label = owner_info[1] if owner_info else None

        p2 = _classify_pass2_exemption(
            label=label,
            rel_path=rel_path,
            sig_s=sig_s,
            doc_s=doc_s,
            owner_label=owner_label,
            is_test=bool(is_test),
            is_handled=pk in handled_pks,
            is_flow_entry=pk in flow_entry_pks,
            decorator_s=decorator_s,
        )
        if p2 is not None:
            filtered["tests_and_entrypoints"] += 1
            if include_exempted:
                exempted_items.append(
                    _make_exempted_item(
                        nid=nid, label=label, qname=qname, kind=kind, rel_path=rel_path,
                        ls=ls, le=le, reason=p2[0], detail=p2[1],
                    )
                )
            continue

        p3 = _classify_pass3_exemption(
            pk=pk,
            label=label,
            kind=kind,
            rel_path=rel_path,
            ls=ls,
            sig_s=sig_s,
            doc_s=doc_s,
            cross_ref_pks=cross_ref_pks,
            any_ref_pks=any_ref_pks,
            unresolved_ref_names=unresolved_ref_names,
            reflection_names=reflection_names,
            all_exported_names=all_exported_names,
            disk_ref_locs=disk_ref_locs,
            private_callback_locs=private_callback_locs,
        )
        if p3 is not None:
            filtered["exported"] += 1
            if include_exempted:
                exempted_items.append(
                    _make_exempted_item(
                        nid=nid, label=label, qname=qname, kind=kind, rel_path=rel_path,
                        ls=ls, le=le, reason=p3[0], detail=p3[1],
                    )
                )
            continue

        if (
            re.search(r"\boverride\b", sig_s)
            or (
                owner_pk is not None
                and _matches_ancestor(owner_pk, label, inherits_map, type_methods, external_type_pks)
            )
        ):
            filtered["overrides"] += 1
            if include_exempted:
                exempted_items.append(
                    _make_exempted_item(
                        nid=nid, label=label, qname=qname, kind=kind, rel_path=rel_path,
                        ls=ls, le=le, reason="override", detail="Ghi đè phương thức của lớp cha (INHERITS)",
                    )
                )
            continue

        is_protocol = bool(re.search(r"\bProtocol\b|\babstractmethod\b", sig_s + " " + doc_s))
        is_rust_std_trait = rel_path.endswith(".rs") and label in _RUST_STD_TRAIT_METHODS
        is_implements = (
            is_rust_std_trait
            or (
                owner_pk is not None
                and _matches_ancestor(owner_pk, label, implements_map, type_methods, external_type_pks)
            )
        )
        if _is_builtin_or_callback(label) or is_implements or is_protocol:
            filtered["implements_and_builtins"] += 1
            if include_exempted:
                ex_reason = "protocol" if is_protocol else ("interface" if is_implements else "callback")
                ex_detail = (
                    "Phương thức giao thức (Protocol)"
                    if is_protocol
                    else (
                        "Phương thức trait chuẩn Rust"
                        if is_rust_std_trait
                        else ("Triển khai giao diện (IMPLEMENTS)" if is_implements else "Callback chuẩn hoặc dunder method")
                    )
                )
                exempted_items.append(
                    _make_exempted_item(
                        nid=nid, label=label, qname=qname, kind=kind, rel_path=rel_path,
                        ls=ls, le=le, reason=ex_reason, detail=ex_detail,
                    )
                )
            continue

        items.append({
            "node_id": nid,
            "label": label,
            "qualified_name": qname,
            "kind": kind,
            "file": rel_path,
            "line_start": ls,
            "line_end": le,
            "reason": "zero_callers",
            "reachability_score": 0.0,
        })

    cap = max(1, limit)
    capped_items = items[:cap]
    capped_exempted = exempted_items[: (min(cap, 50) if mode == "summary" else cap)] if include_exempted else []
    clone_report = (
        detect_ast_clones_report(
            conn,
            root,
            limit=min(cap, 50),
            source=source,
            keep_file=effective_keep,
        )
        if include_clones and root is not None
        else {"clusters": [], "warnings": [], "skipped_files": []}
    )
    clone_clusters = list(clone_report["clusters"])

    all_warnings: list[dict[str, Any]] = []
    seen_warn_keys: set[tuple[str, str, str, str]] = set()
    for w in [*ctx["warnings"], *disk_warnings, *clone_report["warnings"]]:
        wkey = (
            str(w.get("code") or ""),
            str(w.get("file") or ""),
            str(w.get("table") or ""),
            str(w.get("message") or ""),
        )
        if wkey not in seen_warn_keys:
            seen_warn_keys.add(wkey)
            all_warnings.append(w)

    all_skipped: list[dict[str, Any]] = []
    seen_skip_keys: set[tuple[str, str, str]] = set()
    for sk in [*disk_skipped, *clone_report["skipped_files"]]:
        skey = (str(sk.get("file") or ""), str(sk.get("reason") or ""), str(sk.get("stage") or ""))
        if skey not in seen_skip_keys:
            seen_skip_keys.add(skey)
            all_skipped.append(sk)

    return {
        "items": capped_items,
        "candidates": capped_items,
        "exempted": capped_exempted,
        "cloneClusters": clone_clusters,
        "total": len(items),
        "scanned_symbols": scanned,
        "mode": mode,
        "filtered_out": filtered,
        "warnings": all_warnings,
        "scan_warnings": all_warnings,
        "skipped_files": all_skipped,
    }
