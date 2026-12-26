"""Giai đoạn 2: nối tham chiếu chưa phân giải thành cạnh có bằng chứng và mã quy tắc nguồn gốc (`loai_con = rule_id`).

Nguyên tắc: chỉ tạo cạnh khi có đúng một ứng viên ở mức đầu tiên có ứng viên; nhiều ứng viên thì không đoán.
Điểm: 0,9 (cùng lớp/cùng tệp), 0,8 (tệp đã import), 0,5 (duy nhất trong project). Import khớp đường dẫn là chắc chắn (EXTRACTED).
"""
from __future__ import annotations

import posixpath
import re
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from nexgraph_engine.adapters.graphify.extract import _file_node_id

from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.index.call_order import apply_call_order_to_store
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node, UnresolvedRef

TYPE_KINDS = {NodeKind.CLASS, NodeKind.WIDGET, NodeKind.MIXIN, NodeKind.ENUM, NodeKind.TYPE}
SAME_SCOPE, IMPORTED, GLOBAL = 0.9, 0.8, 0.5

# Danh mục `rule_id` tường minh cho cột `canh.loai_con` (W1.2 provenance, đều <= 50 ký tự).
RULE_IMPORTS_PACKAGE = "imports.package"
RULE_IMPORTS_RELATIVE = "imports.relative"
RULE_IMPORTS_INCLUDE = "imports.include"
RULE_IMPORTS_GID = "imports.gid"
RULE_IMPORTS_BASENAME = "imports.basename"
RULE_IMPORTS_PYTHON = "imports.python"
RULE_IMPORTS_RUST = "imports.rust"
RULE_IMPORTS_GO = "imports.go"
RULE_IMPORTS_SCALA = "imports.scala"

RULE_HERITAGE_SAME_FILE = "heritage.same_file"
RULE_HERITAGE_IMPORTED = "heritage.imported"
RULE_HERITAGE_GLOBAL = "heritage.global_unique"
RULE_HERITAGE_ALIAS = "heritage.import_alias"
RULE_HERITAGE_MIXIN = "heritage.mixin"
RULE_HERITAGE_ON = "heritage.on"

RULE_CALLS_SAME_CLASS = "calls.same_class"
RULE_CALLS_SAME_FILE = "calls.same_file"
RULE_CALLS_THIS_MEMBER = "calls.this_member"
RULE_CALLS_TYPED_RECEIVER = "calls.typed_receiver"
RULE_CALLS_SELF_FIELD_RECEIVER = "calls.self_field_receiver"
RULE_CALLS_CONSTRUCT = "calls.construct"
RULE_CALLS_MODULE_MEMBER = "calls.module_member"
RULE_CALLS_IMPORT_ALIAS = "calls.import_alias"
RULE_CALLS_IMPORTED = "calls.imported"
RULE_CALLS_GLOBAL = "calls.global_unique"
RULE_CALLS_GENERATED_FROMJSON = "calls.generated_fromjson"

RULE_DOCUMENTS_MEMBER = "documents.member"
RULE_DOCUMENTS_GLOBAL = "documents.global"
RULE_DOC_LINK = "doc.link"
_DOC_FILE_SUFFIXES = (".md", ".mdx", ".qmd", ".rst", ".txt", ".skill")

_DART_GEN_JSON_RE = re.compile(r"^_\$([A-Z][A-Za-z0-9_]*)(?:FromJson|ToJson)$")
_GENERIC_CALL_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)<([A-Za-z_][A-Za-z0-9_]*)>\(\)$")

# Phân vùng họ ngôn ngữ tương thích để tránh nối nhầm xuyên ngôn ngữ ở mức toàn cục/basename.
_EXT_FAMILY: dict[str, str] = {
    ".py": "python", ".pyi": "python",
    ".ts": "js", ".tsx": "js", ".mts": "js", ".cts": "js",
    ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js",
    ".vue": "js", ".svelte": "js", ".astro": "js",
    ".rs": "rust",
    ".go": "go",
    ".c": "c_cpp", ".h": "c_cpp", ".cpp": "c_cpp", ".cc": "c_cpp", ".cxx": "c_cpp",
    ".hpp": "c_cpp", ".hh": "c_cpp", ".hxx": "c_cpp", ".m": "c_cpp", ".mm": "c_cpp",
    ".java": "jvm", ".kt": "jvm", ".kts": "jvm", ".scala": "jvm", ".sc": "jvm",
    ".cs": "csharp",
    ".dart": "dart",
    ".swift": "swift",
    ".rb": "ruby",
    ".php": "php",
    ".sol": "solidity",
    ".sh": "shell", ".bash": "shell", ".zsh": "shell",
    ".lua": "lua",
    ".r": "r",
    ".pas": "pascal", ".pp": "pascal", ".dpr": "pascal", ".dpk": "pascal", ".lpr": "pascal",
}

# Danh sách hàm/kiểu chuẩn/builtin phổ biến: KHÔNG được phép nối mò ở mức `global_unique` / `construct`
# (vẫn phân giải bình thường ở mức cùng tệp hoặc tệp đã import tường minh).
_GLOBAL_BUILTIN_COMMON = frozenset({
    "new", "default", "clone", "copy", "from", "into", "get", "set", "len", "size", "count",
    "keys", "values", "items", "map", "filter", "reduce", "find", "sort", "push", "pop",
    "shift", "slice", "split", "join", "trim", "strip", "replace", "match", "test", "exec",
    "run", "call", "apply", "bind", "next", "open", "close", "read", "write", "delete",
    "remove", "clear", "update", "insert", "append", "extend", "add", "has", "contains",
    "index", "format", "parse", "stringify", "toString", "valueOf", "equals", "hashCode",
    "compare", "min", "max", "abs", "sum", "any", "all", "zip", "range", "print", "log",
    "warn", "error", "debug", "info", "trace", "assert", "raise", "throw", "ok", "err",
    "some", "none", "act", "patch", "mock", "spy", "fn",
})
_GLOBAL_BUILTIN_BY_FAMILY: dict[str, frozenset[str]] = {
    "python": frozenset({
        "list", "dict", "set", "tuple", "str", "int", "float", "bool", "bytes", "bytearray",
        "object", "type", "super", "property", "classmethod", "staticmethod", "enumerate",
        "isinstance", "issubclass", "hasattr", "getattr", "setattr", "delattr", "callable",
        "iter", "reversed", "sorted", "round", "divmod", "pow", "chr", "ord", "hex", "oct",
        "bin", "id", "hash", "repr", "ascii", "vars", "dir", "locals", "globals", "eval",
        "compile", "input", "breakpoint", "memoryview", "frozenset", "complex", "Exception",
        "ValueError", "TypeError", "KeyError", "RuntimeError", "OSError", "Path", "dataclass",
        "field",
    }),
    "js": frozenset({
        "Math", "Array", "Object", "String", "Number", "Boolean", "Symbol", "BigInt",
        "Function", "Date", "RegExp", "Error", "TypeError", "RangeError", "Map", "Set",
        "WeakMap", "WeakSet", "Promise", "Proxy", "Reflect", "JSON", "Intl", "URL",
        "URLSearchParams", "Buffer", "console", "process", "window", "document", "globalThis",
        "fetch", "Request", "Response", "Headers", "AbortController", "Event", "CustomEvent",
        "FormData", "Blob", "File", "ReadableStream", "WritableStream", "TextEncoder",
        "TextDecoder", "WebSocket", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
        "queueMicrotask", "structuredClone", "atob", "btoa", "encodeURI", "decodeURI",
        "encodeURIComponent", "decodeURIComponent", "parseInt", "parseFloat", "isNaN",
        "isFinite", "require", "resolve", "reject", "readFileSync", "writeFileSync",
        "existsSync", "mkdirSync", "rmSync", "unlinkSync", "readdirSync", "statSync",
        "pathToFileURL", "fileURLToPath", "dirname", "basename", "extname", "relative",
        "describe", "it", "test", "expect", "beforeEach", "afterEach", "beforeAll", "afterAll",
        "vi", "jest", "createHash", "randomUUID", "writeFile", "readFile",
    }),
    "rust": frozenset({
        "Vec", "String", "Option", "Result", "Box", "Rc", "Arc", "Cell", "RefCell", "Mutex",
        "RwLock", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "Cow", "Pin", "Path",
        "PathBuf", "Some", "None", "Ok", "Err", "Default", "Clone", "Copy", "Debug", "Display",
        "Drop", "From", "Into", "TryFrom", "TryInto", "AsRef", "AsMut", "Deref", "DerefMut",
        "Iterator", "IntoIterator", "Send", "Sync", "Eq", "PartialEq", "Ord", "PartialOrd",
        "Hash", "Serialize", "Deserialize", "panic", "todo", "unimplemented", "unreachable",
        "vec", "println", "eprintln", "writeln", "dbg", "assert_eq", "assert_ne", "matches",
    }),
    "jvm": frozenset({
        "List", "Set", "Map", "Seq", "Vector", "Array", "Option", "Some", "None", "Either",
        "Left", "Right", "Try", "Success", "Failure", "Future", "Promise", "String", "Object",
        "Any", "Unit", "Nothing", "Int", "Long", "Double", "Float", "Boolean", "Byte", "Char",
        "Short", "BigInt", "BigDecimal", "Throwable", "Exception", "RuntimeException",
        "println", "require", "check", "listOf", "mapOf", "setOf", "mutableListOf",
        "emptyList", "arrayOf",
    }),
    "go": frozenset({
        "make", "cap", "panic", "recover", "complex", "real", "imag", "error", "string", "int",
        "byte", "rune", "any", "context", "fmt", "os", "io", "strings", "bytes", "time", "sync",
        "json", "http", "path", "filepath", "errors", "math", "regexp", "strconv", "reflect",
        "testing",
    }),
}


def _lang_family(rel_path: str | None, *, inc_family: str = "c_cpp") -> str:
    if not rel_path:
        return ""
    dot = rel_path.rfind(".")
    if dot < 0:
        return ""
    ext = rel_path[dot:].lower()
    if ext == ".inc":
        return inc_family
    return _EXT_FAMILY.get(ext, rel_path[dot + 1:].lower())


def _is_global_builtin(name: str, family: str) -> bool:
    if name in _GLOBAL_BUILTIN_COMMON:
        return True
    fam_set = _GLOBAL_BUILTIN_BY_FAMILY.get(family)
    return bool(fam_set and name in fam_set)


def _strip_py_src_prefix(rel_path: str) -> list[str]:
    """Sinh các đường dẫn mô-đun ứng viên cho tệp Python (hỗ trợ PEP 517 `src/` và `<subpkg>/src/`)."""
    out: list[str] = []
    parts = rel_path.split("/")
    for idx in range(len(parts)):
        if idx == 0 or (idx >= 1 and parts[idx - 1] == "src"):
            sub = parts[idx:]
            if not sub:
                continue
            last = sub[-1]
            stem = last.rsplit(".", 1)[0] if "." in last else last
            if stem == "__init__":
                pkg_parts = sub[:-1]
                if pkg_parts:
                    out.append(".".join(pkg_parts))
                out.append(".".join([*pkg_parts, "__init__"]) if pkg_parts else "__init__")
            else:
                out.append(".".join([*sub[:-1], stem]))
    return list(dict.fromkeys(p for p in out if p))


@dataclass(frozen=True)
class _Hit:
    node: Node
    score: float
    rule_id: str


def _package_name(pubspec_text: str | None) -> str | None:
    m = re.search(r"^name:\s*([A-Za-z0-9_]+)", pubspec_text or "", re.M)
    return m.group(1) if m else None


@lru_cache(maxsize=200_000)
def _gid(rel_path: str) -> str:
    """Id tệp theo bộ trích xuất đa ngôn ngữ; hàm thuần của đường dẫn nên nhớ lại giữa các lần refresh."""
    return _file_node_id(Path(rel_path))


def _short_qualified(n: Node) -> str:
    """Tên ngắn chuẩn hoá cho nút kiểu Graphify (`repo.py::find_user()` -> `find_user`)."""
    q = n.qualified_name
    if "::" in q:
        q = q.split("::", 1)[1]
    return q.removesuffix("()")


class _Index:
    def __init__(self, nodes: list[Node]) -> None:
        self.by_id = {n.id: n for n in nodes}
        self.files = {n.file for n in nodes if n.kind == NodeKind.FILE and n.file}
        self.inc_family = (
            "pascal"
            if any(f.lower().endswith((".pas", ".pp", ".dpr", ".dpk", ".lpr")) for f in self.files)
            else "c_cpp"
        )
        self.file_is_test = {n.file: n.is_test for n in nodes if n.kind == NodeKind.FILE and n.file}
        # Bộ trích xuất đa ngôn ngữ (generic.py) đặt tên import là id tệp của nó (`pkg/mod.py` -> `pkg_mod`).
        by_gid: dict[str, list[str]] = defaultdict(list)
        for f in self.files:
            if not f.endswith(".dart"):
                by_gid[_gid(f)].append(f)
        self.file_by_gid = {g: fs[0] for g, fs in by_gid.items() if len(fs) == 1}  # trùng id thì không đoán
        self.files_by_name: dict[str, list[str]] = defaultdict(list)
        self.py_by_module: dict[str, list[str]] = defaultdict(list)
        self.py_by_gid: dict[str, list[str]] = defaultdict(list)
        self.rs_crate_roots: dict[str, list[str]] = defaultdict(list)
        self.rs_src_roots: list[str] = []
        self.go_pkg_files: dict[str, list[str]] = defaultdict(list)
        self.go_pkg_by_slug: dict[str, list[str]] = defaultdict(list)
        self.scala_by_fqn: dict[str, list[str]] = defaultdict(list)
        self.scala_by_pkg: dict[str, list[str]] = defaultdict(list)
        self._index_file_paths()
        self.types: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.funcs: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.members: dict[tuple[str, str], dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.g_types: dict[str, list[Node]] = defaultdict(list)
        self.g_funcs: dict[str, list[Node]] = defaultdict(list)
        self.g_types_by_family: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self.g_funcs_by_family: dict[str, dict[str, list[Node]]] = defaultdict(lambda: defaultdict(list))
        self._index_symbols(nodes)

    def _index_python_file(self, f: str) -> None:
        for mod in _strip_py_src_prefix(f):
            if f not in self.py_by_module[mod]:
                self.py_by_module[mod].append(f)
            slug = mod.replace(".", "_")
            if f not in self.py_by_gid[slug]:
                self.py_by_gid[slug].append(f)
            if "." in mod:
                parts = mod.split(".")
                short_slug = f"{parts[-2]}_{parts[-1]}"
                if short_slug != slug and f not in self.py_by_gid[short_slug]:
                    self.py_by_gid[short_slug].append(f)

    def _index_scala_file(self, f: str) -> None:
        stem = f.rsplit(".", 1)[0]
        parts = stem.split("/")
        # Lập chỉ mục các hậu tố gói/tệp dạng dotted (vd. `io.joern.x2cpg.Ast` sau `src/main/scala/`).
        for i in range(len(parts)):
            if i == 0 or parts[i - 1] in ("scala", "java", "src", "main", "test"):
                fqn = ".".join(parts[i:])
                self.scala_by_fqn[fqn].append(f)
                if len(parts) - i >= 2:
                    pkg = ".".join(parts[i:-1])
                    self.scala_by_pkg[pkg].append(f)

    def _index_file_paths(self) -> None:
        for f in sorted(self.files):
            self.files_by_name[posixpath.basename(f)].append(f)
            if f.endswith((".py", ".pyi")):
                self._index_python_file(f)
            elif f.endswith(".rs"):
                if f == "src/lib.rs" or f == "src/main.rs" or f.endswith(("/src/lib.rs", "/src/main.rs")):
                    src_dir = posixpath.dirname(f)
                    if src_dir not in self.rs_src_roots:
                        self.rs_src_roots.append(src_dir)
                    crate_dir = posixpath.dirname(src_dir)
                    crate_name = posixpath.basename(crate_dir).replace("-", "_") if crate_dir else ""
                    if crate_name:
                        self.rs_crate_roots[crate_name].append(src_dir)
            elif f.endswith(".go") and not f.endswith("_test.go"):
                self.go_pkg_files[posixpath.dirname(f)].append(f)
            elif f.endswith((".scala", ".sc")):
                self._index_scala_file(f)
        self.rs_src_roots.sort(key=len, reverse=True)
        for pkg_dir in self.go_pkg_files:
            if not pkg_dir:
                continue
            slug = re.sub(r"[^a-z0-9]+", "_", pkg_dir.lower()).strip("_")
            if not slug:
                continue
            self.go_pkg_by_slug[slug].append(pkg_dir)
            parts = pkg_dir.split("/")
            for i in range(1, len(parts)):
                sub_slug = re.sub(r"[^a-z0-9]+", "_", "/".join(parts[i:]).lower()).strip("_")
                if sub_slug:
                    self.go_pkg_by_slug[sub_slug].append(pkg_dir)

    def lang_family(self, rel_path: str | None) -> str:
        return _lang_family(rel_path, inc_family=self.inc_family)

    def _index_symbols(self, nodes: list[Node]) -> None:
        for n in nodes:
            if not n.file:
                continue
            short_q = _short_qualified(n)
            fam = self.lang_family(n.file)
            if n.kind in TYPE_KINDS:
                self.types[n.file][n.qualified_name].append(n)
                self.g_types[n.qualified_name].append(n)
                self.g_types_by_family[fam][n.qualified_name].append(n)
                if short_q and short_q != n.qualified_name:
                    self.types[n.file][short_q].append(n)
                    self.g_types[short_q].append(n)
                    self.g_types_by_family[fam][short_q].append(n)
            elif n.kind == NodeKind.FUNCTION:
                self.funcs[n.file][n.qualified_name].append(n)
                self.g_funcs[n.qualified_name].append(n)
                self.g_funcs_by_family[fam][n.qualified_name].append(n)
                if short_q and short_q != n.qualified_name:
                    self.funcs[n.file][short_q].append(n)
                    self.g_funcs[short_q].append(n)
                    self.g_funcs_by_family[fam][short_q].append(n)
            elif n.kind == NodeKind.METHOD:
                bare_label = n.label.removesuffix("()")
                raw_owner = n.qualified_name.rsplit(".", 1)[0] if "." in n.qualified_name else None
                if raw_owner is not None:
                    self.members[(n.file, raw_owner)][n.label].append(n)
                    if bare_label and bare_label != n.label:
                        self.members[(n.file, raw_owner)][bare_label].append(n)
                if "::" in n.qualified_name and "." in short_q:
                    short_owner, short_name = short_q.rsplit(".", 1)
                    if short_owner != raw_owner:
                        self.members[(n.file, short_owner)][short_name].append(n)
                        if bare_label and bare_label != short_name:
                            self.members[(n.file, short_owner)][bare_label].append(n)

    @staticmethod
    def owner_of(src: Node) -> str | None:
        if src.kind != NodeKind.METHOD:
            return None
        q = src.qualified_name.split("::", 1)[1] if "::" in src.qualified_name else src.qualified_name
        return q.rsplit(".", 1)[0] if "." in q else None


def _only(cands: list[Node]) -> Node | None:
    return cands[0] if len(cands) == 1 else None


def _only_str(cands: list[str]) -> str | None:
    return cands[0] if len(cands) == 1 else None


def _include_target(idx: _Index, uri: str, src_file: str) -> str | None:
    """Tệp cho `#include <a/b.h>`: khớp theo **đoạn** đường dẫn, không khớp mỗi tên tệp.

    Nhiều ứng viên → chọn tệp có thư mục gần tệp đang include nhất nếu phân định được duy nhất; không thì bỏ.
    """
    if not uri:
        return None
    cands = sorted(f for f in idx.files if f == uri or f.endswith("/" + uri))
    if len(cands) <= 1:
        return cands[0] if cands else None
    base = posixpath.dirname(src_file)

    def distance(path: str) -> tuple[int, int]:
        rel = posixpath.relpath(path, base or ".")
        return (sum(1 for part in rel.split("/") if part == ".."), len(rel))

    best = min(cands, key=distance)
    return best if sum(1 for c in cands if distance(c) == distance(best)) == 1 else None


def _module_path(rel: str) -> str:
    """Đường dẫn tệp → đường dẫn mô-đun Python: `app/models.py` → `app.models`."""
    head, _, name = rel.rpartition("/")
    stem = name.rsplit(".", 1)[0] if "." in name else name
    return f"{head.replace('/', '.')}.{stem}" if head else stem


def _levels(levels: list[tuple[list[Node], float, str]]) -> _Hit | None:
    """Mức đầu tiên có ứng viên quyết định: đúng một thì chọn, nhiều hơn thì bỏ (không đoán)."""
    for cands, score, rule_id in levels:
        if cands:
            n = _only(cands)
            return _Hit(n, score, rule_id) if n else None
    return None


SUBSET_MAX_REFS = 20_000  # nhiều tham chiếu hơn mức này (lập chỉ mục đầy đủ) thì nạp cả đồ thị rẻ hơn


def _candidate_nodes(store: GraphStore, pending: list[tuple[int, UnresolvedRef]],
                     bindings: dict[str, dict[str, str]],
                     extra_ids: Iterable[str] = ()):
    """Các nút mà lần phân giải này có thể chạm tới.

    Mọi tra cứu trong `_Index` đều theo khoá chính xác (tên đầy đủ của kiểu/hàm, nhãn của phương thức, id nút nguồn),
    và mọi khoá đều rút ra từ tên tham chiếu, kiểu biến đã ghi hoặc lớp chứa nút nguồn. Nạp đúng các nút mang những
    tên đó cho cùng kết quả với nạp cả đồ thị, mà không phải dựng 215.000 đối tượng mỗi lần cập nhật một tệp.
    """
    if len(pending) > SUBSET_MAX_REFS:
        return store.all_nodes()
    names: set[str] = set(extra_ids)
    for _, ref in pending:
        names.add(ref.source)
        raw = ref.name
        for prefix in ("mixin:", "on:"):
            if raw.startswith(prefix):
                raw = raw[len(prefix):]
        for form in (raw, raw.replace("()", ""), raw.replace("::", "."), re.sub(r"<[^>]*>|\[\]", "", raw)):
            names.add(form)
            for part in form.split("."):
                names.add(part)
                if part and not part.endswith("()"):
                    names.add(f"{part}()")
            for targ in re.findall(r"<([A-Za-z_][A-Za-z0-9_]*)>", raw):
                names.add(targ)
            m_gen = _DART_GEN_JSON_RE.match(raw)
            if m_gen:
                names.add(m_gen.group(1))
    for owner in store.pending_ref_owners():
        names.add(owner)
        names.add(owner.rsplit(".", 1)[0])
    for table in bindings.values():
        for val in table.values():
            names.add(val)
            names.update(val.split("."))
    return store.nodes_for_names(names)


_ALIAS_PREFIX = "alias:"


def _import_aliases(bindings: dict[str, dict[str, str]]) -> dict[str, dict[str, tuple[str | None, str]]]:
    """Tách bí danh import (`alias:<local> -> <module>.<orig>` hoặc `<orig>`) theo tệp."""
    out: dict[str, dict[str, tuple[str | None, str]]] = {}
    for owner_id, table in bindings.items():
        if not owner_id.endswith("#file"):
            continue
        file = owner_id[:-5]
        for key, spec in table.items():
            if not key.startswith(_ALIAS_PREFIX) or not spec:
                continue
            local = key[len(_ALIAS_PREFIX):]
            if not local:
                continue
            if "." in spec:
                mod, orig = spec.rsplit(".", 1)
                out.setdefault(file, {})[local] = (mod or None, orig)
            else:
                out.setdefault(file, {})[local] = (None, spec)
    return out


class _Resolver:
    """Phân giải 4 nhóm tham chiếu: import, kế thừa/triển khai, lời gọi và tài liệu."""

    def __init__(
        self,
        idx: _Index,
        bindings: dict[str, dict[str, str]],
        import_aliases: dict[str, dict[str, tuple[str | None, str]]],
        package_name: str | None,
        initial_imports: Iterable[tuple[str, str, str | None]],
        initial_heritage: Iterable[tuple[str, str]] = (),
    ) -> None:
        self.idx = idx
        self.bindings = bindings
        self.import_aliases = import_aliases
        self.package_name = package_name
        self.resolved: list[int] = []
        self.new_edges: list[Edge] = []
        self.imports: dict[str, list[tuple[str, str | None]]] = defaultdict(list)  # tệp -> [(tệp đích, subtype)]
        for src_file, dst_file, st in initial_imports:  # import đã phân giải ở lần trước (cập nhật tăng dần)
            self.imports[src_file].append((dst_file, st))
        self.supers: dict[str, list[str]] = defaultdict(list)
        for src_id, dst_id in initial_heritage:
            if dst_id not in self.supers[src_id]:
                self.supers[src_id].append(dst_id)

    def _add_edge(
        self,
        ref: UnresolvedRef,
        target: Node,
        type_: EdgeType,
        score: float,
        subtype: str | None = None,
        exact: bool = False,
    ) -> None:
        self.new_edges.append(
            Edge(
                source=ref.source,
                target=target.id,
                type=type_,
                subtype=subtype,
                confidence=Confidence.EXTRACTED if exact else Confidence.INFERRED,
                confidence_score=1.0 if exact else score,
                origin=Origin.RESOLVER,
                line=ref.line,
                col=ref.col,
            )
        )

    def _resolve_python_import(self, src_file: str, uri: str) -> str | None:
        cleaned = uri.strip()
        if not cleaned:
            return None
        # Relative dotted import (`.foo`, `..bar.baz`)
        if cleaned.startswith("."):
            dots = len(cleaned) - len(cleaned.lstrip("."))
            rest = cleaned[dots:]
            base_dir = posixpath.dirname(src_file)
            parts = [p for p in base_dir.split("/") if p]
            up = dots - 1
            if up > len(parts):
                return None
            anchor = parts[: len(parts) - up] if up else parts
            rel_parts = [*anchor, *(p for p in rest.split(".") if p)]
            rel_base = "/".join(rel_parts)
            for cand in (f"{rel_base}.py", f"{rel_base}/__init__.py", f"{rel_base}.pyi"):
                if cand in self.idx.files:
                    return cand
            return None
        mod = cleaned.replace("/", ".")
        cands = self.idx.py_by_module.get(mod)
        if cands:
            return _only_str(cands)
        # Khi import ký hiệu (`pkg.mod.Class`), lùi 1 đoạn để trỏ về tệp mô-đun (`pkg.mod`).
        if "." in mod:
            parent_mod = mod.rsplit(".", 1)[0]
            parent_cands = self.idx.py_by_module.get(parent_mod)
            if parent_cands:
                return _only_str(parent_cands)
        # Vendor GID không dấu chấm (`treeweft_application`, `pkg_mod`)
        gid_cands = self.idx.py_by_gid.get(cleaned)
        if gid_cands:
            return _only_str(gid_cands)
        if cleaned.endswith("___init__"):
            gid_cands = self.idx.py_by_gid.get(cleaned[: -len("___init__")])
            if gid_cands:
                return _only_str(gid_cands)
        return None

    def _rust_probe_segments(self, base_dir: str, segments: list[str]) -> str | None:
        if not segments:
            for cand in ("lib.rs", "mod.rs", "main.rs"):
                p = f"{base_dir}/{cand}" if base_dir else cand
                if p in self.idx.files:
                    return p
            return None
        for end in (len(segments), len(segments) - 1):
            if end <= 0:
                continue
            sub = "/".join(segments[:end])
            prefix = f"{base_dir}/{sub}" if base_dir else sub
            for cand in (f"{prefix}.rs", f"{prefix}/mod.rs"):
                if cand in self.idx.files:
                    return cand
        return None

    def _resolve_rust_import(self, src_file: str, uri: str) -> str | None:
        cleaned = uri.strip().rstrip(";").strip()
        if not cleaned:
            return None
        if "::" in cleaned:
            raw_parts = [p.strip() for p in cleaned.split("::") if p.strip() and p.strip() != "*"]
            if not raw_parts:
                return None
            head = raw_parts[0]
            rest = raw_parts[1:]
            if head == "crate":
                crate_src = next(
                    (s for s in self.idx.rs_src_roots if src_file.startswith(s + "/") or posixpath.dirname(src_file) == s),
                    "src" if "src/lib.rs" in self.idx.files or "src/main.rs" in self.idx.files else "",
                )
                return self._rust_probe_segments(crate_src, rest)
            if head == "super":
                cur_dir = posixpath.dirname(src_file)
                stem = posixpath.basename(src_file)
                ups = 0
                i = 0
                while i < len(raw_parts) and raw_parts[i] == "super":
                    ups += 1
                    i += 1
                # `foo.rs` nằm trong module `dir`: 1 lần `super` là chính `dir`; `mod.rs`/`lib.rs` lùi thêm 1 cấp.
                steps_up = ups if stem in ("mod.rs", "lib.rs", "main.rs") else max(0, ups - 1)
                parts = [p for p in cur_dir.split("/") if p]
                if steps_up > len(parts):
                    return None
                base_dir = "/".join(parts[: len(parts) - steps_up])
                return self._rust_probe_segments(base_dir, raw_parts[i:])
            if head == "self":
                cur_dir = posixpath.dirname(src_file)
                stem = posixpath.basename(src_file).removesuffix(".rs")
                if stem not in ("mod", "lib", "main"):
                    sub_dir = f"{cur_dir}/{stem}" if cur_dir else stem
                    hit = self._rust_probe_segments(sub_dir, rest)
                    if hit:
                        return hit
                return self._rust_probe_segments(cur_dir, rest)
            # Workspace crate `<crate_name>::...`
            crate_key = head.replace("-", "_")
            crate_srcs = self.idx.rs_crate_roots.get(crate_key)
            if crate_srcs and len(crate_srcs) == 1:
                hit = self._rust_probe_segments(crate_srcs[0], rest)
                if hit:
                    return hit
                lib_rs = f"{crate_srcs[0]}/lib.rs"
                if lib_rs in self.idx.files:
                    return lib_rs
            return None
        # `mod foo;` khai báo module con trong cùng thư mục (hoặc `<stem>/foo.rs`)
        cur_dir = posixpath.dirname(src_file)
        stem = posixpath.basename(src_file).removesuffix(".rs")
        for base in ([cur_dir, f"{cur_dir}/{stem}" if cur_dir else stem] if stem not in ("mod", "lib", "main") else [cur_dir]):
            hit = self._rust_probe_segments(base, [cleaned])
            if hit:
                return hit
        return None

    def _pick_go_pkg_file(self, pkg_dir: str, src_file: str) -> str | None:
        files = [f for f in self.idx.go_pkg_files.get(pkg_dir, ()) if f != src_file]
        if not files:
            return None
        leaf = posixpath.basename(pkg_dir)
        preferred = f"{pkg_dir}/{leaf}.go" if pkg_dir else f"{leaf}.go"
        if preferred in files:
            return preferred
        return files[0]

    def _resolve_go_pkg_slug(self, rest: str, src_file: str) -> str | None:
        slug = re.sub(r"[^a-z0-9]+", "_", rest.lower()).strip("_")
        if not slug:
            return None
        pkg_dirs = list(dict.fromkeys(self.idx.go_pkg_by_slug.get(slug, ())))
        if len(pkg_dirs) == 1:
            return self._pick_go_pkg_file(pkg_dirs[0], src_file)
        # Bóc tiền tố module dạng slug (vd. `github_com_org_repo_internal_parser` -> `internal_parser`).
        # Yêu cầu >= 2 đoạn và gói đích có `/` để không nối nhầm gói ngoài 1 đoạn (vd. `gin`) vào thư mục cục bộ.
        slug_parts = [p for p in slug.split("_") if p]
        for i in range(1, len(slug_parts) - 1):
            tail_slug = "_".join(slug_parts[i:])
            tail_dirs = [
                d for d in dict.fromkeys(self.idx.go_pkg_by_slug.get(tail_slug, ()))
                if "/" in d
            ]
            if len(tail_dirs) == 1:
                return self._pick_go_pkg_file(tail_dirs[0], src_file)
        return None

    def _resolve_go_import(self, src_file: str, uri: str) -> str | None:
        cleaned = uri.strip().strip('"')
        if not cleaned:
            return None
        if cleaned.startswith("go_pkg_"):
            rest = cleaned[len("go_pkg_"):].strip("/")
            if not rest:
                return None
            norm_rel = "" if rest == "." else posixpath.normpath(rest)
            if norm_rel in self.idx.go_pkg_files:
                return self._pick_go_pkg_file(norm_rel, src_file)
            if "/" in norm_rel:
                parts = [p for p in norm_rel.split("/") if p]
                for i in range(1, len(parts)):
                    sub = "/".join(parts[i:])
                    if sub in self.idx.go_pkg_files:
                        return self._pick_go_pkg_file(sub, src_file)
            return self._resolve_go_pkg_slug(rest, src_file)
        if "/" in cleaned:
            parts = [p for p in cleaned.split("/") if p]
            for i in range(len(parts)):
                sub = "/".join(parts[i:])
                if sub in self.idx.go_pkg_files:
                    return self._pick_go_pkg_file(sub, src_file)
        return None

    def _resolve_scala_import(self, src_file: str, uri: str) -> str | None:
        cleaned = uri.strip()
        if not cleaned or "." not in cleaned:
            return None
        # Bỏ hậu tố wildcard `._` / `.*` / `{...}`
        cleaned = re.sub(r"\.(?:_|\*|\{[^}]*\})$", "", cleaned)
        cands = self.idx.scala_by_fqn.get(cleaned)
        if cands:
            hit = _only_str([f for f in cands if f != src_file])
            if hit:
                return hit
        if "." in cleaned:
            parent = cleaned.rsplit(".", 1)[0]
            cands = self.idx.scala_by_fqn.get(parent)
            if cands:
                hit = _only_str([f for f in cands if f != src_file])
                if hit:
                    return hit
        pkg_cands = self.idx.scala_by_pkg.get(cleaned)
        if pkg_cands:
            hit = _only_str([f for f in pkg_cands if f != src_file])
            if hit:
                return hit
        return None

    def _import_target(self, src_file: str, uri: str) -> tuple[str | None, str]:
        if uri.startswith("<") and uri.endswith(">"):  # `#include <a/b.h>`
            # Header hệ thống không có trong dự án thì không khớp tệp nào → không cạnh, không tạo nút.
            return _include_target(self.idx, uri[1:-1].strip(), src_file), RULE_IMPORTS_INCLUDE
        target_rel: str | None = None
        rule = RULE_IMPORTS_RELATIVE
        if uri.startswith("package:"):
            m = re.match(r"package:([^/]+)/(.+)", uri)
            if m and self.package_name and m.group(1) == self.package_name:
                target_rel = f"lib/{m.group(2)}"
                rule = RULE_IMPORTS_PACKAGE
        elif src_file.endswith((".py", ".pyi")):
            py_hit = self._resolve_python_import(src_file, uri)
            if py_hit:
                return py_hit, RULE_IMPORTS_PYTHON
        elif src_file.endswith(".rs"):
            rs_hit = self._resolve_rust_import(src_file, uri)
            if rs_hit:
                return rs_hit, RULE_IMPORTS_RUST
        elif src_file.endswith(".go"):
            go_hit = self._resolve_go_import(src_file, uri)
            if go_hit:
                return go_hit, RULE_IMPORTS_GO
        elif src_file.endswith((".scala", ".sc")):
            sc_hit = self._resolve_scala_import(src_file, uri)
            if sc_hit:
                return sc_hit, RULE_IMPORTS_SCALA

        if not target_rel and ":" not in uri.split("/")[0]:
            joined = posixpath.normpath(posixpath.join(posixpath.dirname(src_file), uri))
            target_rel = joined if not joined.startswith("..") else None
            rule = RULE_IMPORTS_RELATIVE
        if (not target_rel or target_rel not in self.idx.files) and not src_file.endswith(".dart"):
            # `#include "x/y.h"` qua thư mục -I: tệp duy nhất trong dự án có đường dẫn kết thúc bằng `x/y.h`
            src_fam = self.idx.lang_family(src_file)
            by_gid = self.idx.file_by_gid.get(uri)
            if by_gid and (not src_fam or self.idx.lang_family(by_gid) == src_fam):
                return by_gid, RULE_IMPORTS_GID
            by_name = self.idx.files_by_name.get(posixpath.basename(uri), [])
            matched = _only_str([
                f for f in by_name
                if (f == uri or f.endswith("/" + uri)) and (not src_fam or self.idx.lang_family(f) == src_fam)
            ])
            return matched, RULE_IMPORTS_BASENAME
        return target_rel, rule

    def resolve_imports(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        explicit_parts: set[tuple[str, str]] = set()
        resolved_parts: list[tuple[str, str]] = []
        for ref_id, ref in pending:
            if ref.type == EdgeType.REFERENCES:
                src = self.idx.by_id.get(ref.source)
                if src is None or not src.file or not src.file.lower().endswith(_DOC_FILE_SUFFIXES):
                    continue
                target_rel, _ = self._import_target(src.file, ref.name)
                if target_rel and target_rel in self.idx.files and target_rel != src.file:
                    self._add_edge(
                        ref, self.idx.by_id[f"{target_rel}#file"], EdgeType.REFERENCES, 1.0, RULE_DOC_LINK, exact=True
                    )
                    self.resolved.append(ref_id)
                continue
            if ref.type != EdgeType.IMPORTS:
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            subtype: str | None = None
            uri = ref.name
            # Giữ nguyên `'export'` và `'part'` để tương thích với `GraphStore.has_export_edges()` và `_visible()`.
            for prefix, st in (("export:", "export"), ("part:", "part")):
                if uri.startswith(prefix):
                    uri, subtype = uri[len(prefix):], st
            target_rel, rule_id = self._import_target(src.file, uri)
            if target_rel and target_rel in self.idx.files and target_rel != src.file:
                self._add_edge(ref, self.idx.by_id[f"{target_rel}#file"], EdgeType.IMPORTS, 1.0, subtype or rule_id, exact=True)
                self.imports[src.file].append((target_rel, subtype or rule_id))
                if subtype == "part":
                    explicit_parts.add((src.file, target_rel))
                    resolved_parts.append((src.file, target_rel))
                self.resolved.append(ref_id)
        # W2.3: bảo đảm `part` / `part of` luôn hai chiều nội bộ ngay cả khi tệp con dùng `part of my_lib;`.
        for src_file, target_rel in resolved_parts:
            if (target_rel, src_file) not in explicit_parts:
                rev_src = self.idx.by_id.get(f"{target_rel}#file")
                rev_dst = self.idx.by_id.get(f"{src_file}#file")
                if rev_src is not None and rev_dst is not None:
                    self.new_edges.append(
                        Edge(
                            source=rev_src.id, target=rev_dst.id, type=EdgeType.IMPORTS, subtype="part",
                            confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.RESOLVER, line=1, col=0,
                        )
                    )
                    self.imports[target_rel].append((src_file, "part"))
                    explicit_parts.add((target_rel, src_file))

    def _visible(self, file: str) -> list[str]:
        out = [t for t, _ in self.imports.get(file, [])]
        for t, st in list(self.imports.get(file, [])):  # export một cấp; tệp `part` chia sẻ import của thư viện gốc
            if st == "part":
                out += [x for x, _ in self.imports.get(t, []) if x != file]
            else:
                out += [x for x, xst in self.imports.get(t, []) if xst in ("export", "part") and x != file]
        return list(dict.fromkeys(out))

    def _module_file(self, file: str, prefix: str) -> str | None:
        """Tệp của mô-đun đã import khớp `prefix` (`models`, `app.models`); mơ hồ thì bỏ."""
        if not prefix:
            return None
        vis = self._visible(file)
        cands = [f for f in vis if (path := _module_path(f)) == prefix or path.endswith("." + prefix)]
        if not cands:
            for suffix in (".__init__", ".index"):
                target_prefix = prefix + suffix
                cands = [
                    f for f in vis
                    if (path := _module_path(f)) == target_prefix or path.endswith("." + target_prefix)
                ]
                if cands:
                    break
        return _only_str(cands)

    def _module_member(self, file: str, prefix: str, name: str) -> _Hit | None:
        """`mod.Class(...)` / `app.models.User(...)`: tìm kiểu/hàm cùng tên trong tệp mô-đun đã import."""
        target = self._module_file(file, prefix)
        if target is None:
            return None
        n = _only(self.idx.types.get(target, {}).get(name, []) + self.idx.funcs.get(target, {}).get(name, []))
        return _Hit(n, IMPORTED, RULE_CALLS_MODULE_MEMBER) if n else None

    def _global_candidates(self, file: str, name: str, *, include_funcs: bool, include_types: bool) -> list[Node]:
        """Ứng viên mức toàn cục đã phân vùng theo họ ngôn ngữ, lọc builtin và chặn tệp test từ mã prod."""
        fam = self.idx.lang_family(file)
        if _is_global_builtin(name, fam):
            return []
        src_is_test = self.idx.file_is_test.get(file, False)
        cands: list[Node] = []
        if include_funcs:
            cands.extend(self.idx.g_funcs_by_family.get(fam, {}).get(name, ()))
        if include_types:
            cands.extend(self.idx.g_types_by_family.get(fam, {}).get(name, ()))
        if not src_is_test:
            cands = [n for n in cands if not n.is_test]
        return cands

    def _resolve_alias_symbol(self, file: str, local_name: str, *, types_only: bool = False) -> _Hit | None:
        spec = self.import_aliases.get(file, {}).get(local_name)
        if spec is None:
            return None
        alias_rule = RULE_HERITAGE_ALIAS if types_only else RULE_CALLS_IMPORT_ALIAS
        target_mod, orig = spec
        if target_mod:
            target = self._module_file(file, target_mod)
            if target is not None:
                cands = self.idx.types.get(target, {}).get(orig, [])
                if not types_only:
                    cands = cands + self.idx.funcs.get(target, {}).get(orig, [])
                n = _only(cands)
                if n is not None:
                    return _Hit(n, IMPORTED, alias_rule)
            # Nếu bí danh đến từ gói ngoài (không khớp tệp nào trong kho), tuyệt đối không rơi về `global_unique`.
            if not target_mod.startswith(".") and self._module_file(file, target_mod) is None:
                fam = self.idx.lang_family(file)
                if fam == "python" and not self.idx.py_by_module.get(target_mod):
                    return None
                if fam == "js":
                    return None
        vis_t = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(orig, [])]
        if types_only:
            return _levels([
                (vis_t, IMPORTED, alias_rule),
                (self._global_candidates(file, orig, include_funcs=False, include_types=True), GLOBAL, alias_rule),
            ])
        vis_f = [n for f in self._visible(file) for n in self.idx.funcs.get(f, {}).get(orig, [])]
        return _levels([
            (vis_f + vis_t, IMPORTED, alias_rule),
            (self._global_candidates(file, orig, include_funcs=True, include_types=True), GLOBAL, alias_rule),
        ])

    def _find_type(self, name: str, file: str) -> _Hit | None:
        vis = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(name, [])]
        hit = _levels([
            (self.idx.types.get(file, {}).get(name, []), SAME_SCOPE, RULE_HERITAGE_SAME_FILE),
            (vis, IMPORTED, RULE_HERITAGE_IMPORTED),
            (self._global_candidates(file, name, include_funcs=False, include_types=True), GLOBAL, RULE_HERITAGE_GLOBAL),
        ])
        if hit is not None:
            return hit
        return self._resolve_alias_symbol(file, name, types_only=True)

    def resolve_heritage(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type not in (EdgeType.INHERITS, EdgeType.IMPLEMENTS):
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            name, subtype = ref.name, None
            for prefix, rule in (("mixin:", RULE_HERITAGE_MIXIN), ("on:", RULE_HERITAGE_ON)):
                if name.startswith(prefix):
                    name, subtype = name[len(prefix):], rule
            hit = self._find_type(name, src.file)
            if hit and hit.node.id != src.id:
                self._add_edge(ref, hit.node, ref.type, hit.score, subtype or hit.rule_id)
                if hit.node.id not in self.supers[src.id]:
                    self.supers[src.id].append(hit.node.id)
                self.resolved.append(ref_id)

    def _member(self, hit: _Hit, name: str, *, rule_id: str) -> _Hit | None:
        if not hit.node.file:
            return None
        n = _only(self.idx.members.get((hit.node.file, hit.node.qualified_name), {}).get(name, []))
        if n is not None:
            return _Hit(n, hit.score, rule_id)
        # Duyệt BFS theo chuỗi kế thừa `INHERITS`/`IMPLEMENTS` (tối đa 8 tầng, chống vòng).
        visited: set[str] = {hit.node.id}
        frontier: list[str] = list(self.supers.get(hit.node.id, ()))
        depth = 0
        while frontier and depth < 8:
            depth += 1
            next_frontier: list[str] = []
            level_hits: list[Node] = []
            for sup_id in frontier:
                if sup_id in visited:
                    continue
                visited.add(sup_id)
                sup = self.idx.by_id.get(sup_id)
                if sup is None or not sup.file:
                    continue
                level_hits.extend(self.idx.members.get((sup.file, sup.qualified_name), {}).get(name, []))
                next_frontier.extend(self.supers.get(sup_id, ()))
            if level_hits:
                found = _only(level_hits)
                return _Hit(found, min(hit.score, IMPORTED), rule_id) if found is not None else None
            frontier = next_frontier
        return None

    def _receiver_type(self, src: Node, recv: str) -> str | None:
        if not src.file:
            return None
        owner = _Index.owner_of(src)
        owner_id = (
            next(
                (n.id for k in TYPE_KINDS for n in self.idx.types.get(src.file, {}).get(owner or "", []) if n.kind == k),
                None,
            )
            if owner
            else None
        )
        return (
            self.bindings.get(src.id, {}).get(recv)
            or (self.bindings.get(owner_id, {}).get(recv) if owner_id else None)
            or self.bindings.get(f"{src.file}#file", {}).get(recv)
        )

    def _resolve_bare_call(self, file: str, owner: str | None, name: str) -> _Hit | None:
        own = self.idx.members.get((file, owner), {}).get(name, []) if owner else []
        hit = _levels([
            (own, SAME_SCOPE, RULE_CALLS_SAME_CLASS),
            (self.idx.funcs.get(file, {}).get(name, []) + self.idx.types.get(file, {}).get(name, []), SAME_SCOPE, RULE_CALLS_SAME_FILE),
        ])
        if hit is None:
            hit = self._resolve_alias_symbol(file, name)
        if hit is None:
            if name in self.import_aliases.get(file, {}):
                # Đã có bí danh import nhưng trỏ sang gói ngoài không nằm trong dự án → không đoán mò toàn cục.
                return None
            vis_f = [n for f in self._visible(file) for n in self.idx.funcs.get(f, {}).get(name, [])]
            vis_t = [n for f in self._visible(file) for n in self.idx.types.get(f, {}).get(name, [])]
            hit = _levels([
                (vis_f + vis_t, IMPORTED, RULE_CALLS_IMPORTED),
                (self._global_candidates(file, name, include_funcs=True, include_types=True), GLOBAL, RULE_CALLS_GLOBAL),
            ])
        return hit

    def _resolve_two_part_call(
        self, src: Node, file: str, owner: str | None, recv: str, name: str
    ) -> tuple[_Hit | None, str | None]:
        if recv == "this":
            own = self.idx.members.get((file, owner), {}).get(name, []) if owner else []
            direct = _levels([(own, SAME_SCOPE, RULE_CALLS_THIS_MEMBER)])
            if direct is not None or not owner:
                return direct, None
            owner_hit = self._find_type(owner, file)
            return (self._member(owner_hit, name, rule_id=RULE_CALLS_THIS_MEMBER) if owner_hit else None), None
        hit: _Hit | None = None
        subtype: str | None = None
        tname = recv if recv[:1].isupper() else self._receiver_type(src, recv)
        type_hit = self._find_type(tname, file) if tname else None
        if type_hit:
            hit = self._member(type_hit, name, rule_id=RULE_CALLS_TYPED_RECEIVER)
            if hit is None and recv[:1].isupper():  # `Type.named(...)`: constructor có tên
                hit, subtype = type_hit, RULE_CALLS_CONSTRUCT
        if hit is None:
            hit = self._module_member(file, recv, name)  # `models.User(...)` với `import ... as models`
        if hit is None and recv in self.import_aliases.get(file, {}):
            target_mod, orig = self.import_aliases[file][recv]
            mod_spec = f"{target_mod}.{orig}" if target_mod else orig
            hit = self._module_member(file, mod_spec, name)
            if hit is not None:
                hit = _Hit(hit.node, hit.score, RULE_CALLS_IMPORT_ALIAS)
        return hit, subtype

    def _resolve_call_parts(
        self, src: Node, file: str, owner: str | None, parts: list[str]
    ) -> tuple[_Hit | None, str | None]:
        if len(parts) == 1:
            return self._resolve_bare_call(file, owner, parts[0]), None
        if len(parts) == 2:
            return self._resolve_two_part_call(src, file, owner, parts[0], parts[1])
        if len(parts) == 3 and parts[0] in ("self", "this"):
            # `self.repo.save()`: kiểu của `self.repo` lấy từ bảng kiểu của lớp (gán hoặc chú thích).
            tname = self._receiver_type(src, parts[1])
            type_hit = self._find_type(tname, file) if tname else None
            return (self._member(type_hit, parts[2], rule_id=RULE_CALLS_SELF_FIELD_RECEIVER) if type_hit else None), None
        if len(parts) > 2:
            mod_hit = self._module_member(file, ".".join(parts[:-1]), parts[-1])  # `app.models.User(...)`
            if mod_hit is not None:
                return mod_hit, None
            return self._resolve_chained_call(src, file, owner, ".".join(parts))
        return None, None

    def _file_binding(self, file: str, key: str) -> str | None:
        val = self.bindings.get(f"{file}#file", {}).get(key)
        if val:
            return val
        for vis in self._visible(file):
            val = self.bindings.get(f"{vis}#file", {}).get(key)
            if val:
                return val
        return None

    def _resolve_chain_root(self, src: Node, file: str, owner: str | None, seg: str) -> _Hit | None:
        if seg in ("this", "self"):
            return self._find_type(owner, file) if owner else None
        m_gen = _GENERIC_CALL_RE.match(seg)
        if m_gen:
            fn_name, type_arg = m_gen.group(1), m_gen.group(2)
            # Chỉ tin kiểu tham số `<User>` khi hàm thực sự khai báo trả về tham số kiểu (`ret_tparam:fn`)
            # hoặc là lời gọi khởi tạo trực tiếp `Type<...>()`.
            if fn_name[:1].isupper():
                return self._find_type(fn_name, file)
            if self._file_binding(file, f"ret_tparam:{fn_name}") is not None:
                return self._find_type(type_arg, file)
            return None
        if seg.endswith("[]"):
            base = seg[:-2]
            elem_type = self._receiver_type(src, f"elem:{base}")
            return self._find_type(elem_type, file) if elem_type else None
        if seg.endswith("()"):
            base = seg[:-2]
            if base[:1].isupper():
                return self._find_type(base, file)
            ret_type = self._file_binding(file, f"ret:{base}")
            return self._find_type(ret_type, file) if ret_type else None
        tname = seg if seg[:1].isupper() else self._receiver_type(src, seg)
        return self._find_type(tname, file) if tname else None

    def _advance_chain(self, cur: _Hit, seg: str, fallback_file: str) -> _Hit | None:
        cls_bindings = self.bindings.get(cur.node.id, {})
        scope_file = cur.node.file or fallback_file
        m_gen = _GENERIC_CALL_RE.match(seg)
        if m_gen:
            m_name, type_arg = m_gen.group(1), m_gen.group(2)
            if cls_bindings.get(f"ret_tparam:{m_name}") is not None:
                return self._find_type(type_arg, fallback_file)
            return None
        if seg.endswith("[]"):
            elem_t = cls_bindings.get(f"elem:{seg[:-2]}")
            return self._find_type(elem_t, scope_file) if elem_t else None
        if seg.endswith("()"):
            ret_t = cls_bindings.get(f"ret:{seg[:-2]}")
            return self._find_type(ret_t, scope_file) if ret_t else None
        fld_t = cls_bindings.get(seg)
        return self._find_type(fld_t, scope_file) if fld_t else None

    def _resolve_chained_call(self, src: Node, file: str, owner: str | None, raw_name: str) -> tuple[_Hit | None, str | None]:
        """W2.3: giải chuỗi receiver có kiểu xác định (`svc.getRepo().save`, `getTyped<User>().save`, `repos[].save`).

        Nếu bất kỳ mắt xích nào không rõ kiểu trả về/kiểu phần tử → trả None (không đoán mò gây WRONG-TARGET).
        """
        segs = raw_name.split(".")
        if len(segs) < 2:
            return None, None
        cur = self._resolve_chain_root(src, file, owner, segs[0])
        if cur is None:
            return None, None
        for seg in segs[1:-1]:
            cur = self._advance_chain(cur, seg, file)
            if cur is None:
                return None, None
        method = segs[-1].removesuffix("()")
        return self._member(cur, method, rule_id=RULE_CALLS_TYPED_RECEIVER), None

    def resolve_calls(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type != EdgeType.CALLS:
                continue
            src = self.idx.by_id.get(ref.source)
            if src is None or not src.file:
                continue
            raw_name = ref.name
            if raw_name.startswith("await:"):
                # W2.3: tuyệt đối không đoán mục tiêu trên biểu thức `await` chưa rõ kiểu tĩnh; giữ nguyên trạng thái `that_bai`.
                continue
            if any(tok in raw_name for tok in ("()", "<", "[]")) and "." in raw_name:
                hit, subtype = self._resolve_chained_call(src, src.file, _Index.owner_of(src), raw_name)
            else:
                parts = raw_name.replace("()", "").split(".")
                hit, subtype = self._resolve_call_parts(src, src.file, _Index.owner_of(src), parts)
                if hit is None and len(parts) == 1 and src.file.endswith(".dart"):
                    m_gen = _DART_GEN_JSON_RE.match(parts[0])
                    if m_gen and self.bindings.get(f"{src.file}#file", {}).get("part_g_dart") == "1":
                        target = _only(self.idx.types.get(src.file, {}).get(m_gen.group(1), []))
                        if target is not None:
                            hit, subtype = _Hit(target, SAME_SCOPE, RULE_CALLS_GENERATED_FROMJSON), RULE_CALLS_GENERATED_FROMJSON
            if hit is None:
                continue
            if hit.node.kind in TYPE_KINDS and subtype is None:
                subtype = RULE_CALLS_CONSTRUCT
            self._add_edge(ref, hit.node, EdgeType.CALLS, hit.score, subtype or hit.rule_id)
            self.resolved.append(ref_id)

    def resolve_documents(self, pending: list[tuple[int, UnresolvedRef]]) -> None:
        for ref_id, ref in pending:
            if ref.type != EdgeType.DOCUMENTS or ref.source not in self.idx.by_id:
                continue
            name = ref.name.replace("::", ".")
            if "." in name:
                owner, x = name.rsplit(".", 1)
                cands = [n for (_, o), names in self.idx.members.items() if o == owner for n in names.get(x, [])]
                hit = _levels([(cands + self.idx.g_types.get(name, []), IMPORTED, RULE_DOCUMENTS_MEMBER)])
            else:
                hit = _levels([(self.idx.g_types.get(name, []) + self.idx.g_funcs.get(name, []), GLOBAL, RULE_DOCUMENTS_GLOBAL)])
            if hit:
                self._add_edge(ref, hit.node, EdgeType.DOCUMENTS, hit.score, hit.rule_id)
                self.resolved.append(ref_id)


def resolve_references(
    store: GraphStore,
    *,
    package_name: str | None,
    created_out: list[Edge] | None = None,
    root: Path | None = None,
) -> tuple[int, int]:
    bindings = store.bindings()
    import_aliases = _import_aliases(bindings)
    pending = store.pending_refs()
    heritage_edges = [
        (str(r[0]), str(r[1]))
        for r in store.conn.execute(
            "SELECT ns.id_nut, nd.id_nut FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('INHERITS', 'IMPLEMENTS')"
        )
    ]
    super_ids = {dst for _, dst in heritage_edges} | {src for src, _ in heritage_edges}
    idx = _Index(list(_candidate_nodes(store, pending, bindings, extra_ids=super_ids)))
    resolver = _Resolver(idx, bindings, import_aliases, package_name, store.import_edges(), heritage_edges)
    resolver.resolve_imports(pending)
    resolver.resolve_heritage(pending)
    resolver.resolve_calls(pending)
    resolver.resolve_documents(pending)

    inserted = store.insert_edges(resolver.new_edges)
    created = len(inserted)
    if created_out is not None:
        # Chỉ báo cáo cạnh thật sự được chèn: cạnh trùng (RB16) hoặc vi phạm RB22 đã bị bỏ qua.
        created_out.extend(inserted)
    store.delete_refs(resolver.resolved)
    remaining = store.fail_pending_refs()
    if root is not None:
        caller_files = {
            src.file
            for e in inserted
            if e.type == EdgeType.CALLS
            and (src := idx.by_id.get(e.source)) is not None
            and src.file
        }
        if caller_files:
            apply_call_order_to_store(store, root, files=caller_files)
    store.commit()
    return created, remaining
