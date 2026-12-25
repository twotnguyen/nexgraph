"""Cạnh liên repo của graph chung (W8), tính lại từ đầu mỗi lần.

Hai lượt của graphify vendor chạy trên một `nx.Graph` dựng gọn từ CSDL các thành viên. Graph này mang
đúng thuộc tính mà hai lượt đó đọc: `repo`, `_callable_class`, cạnh `method`, `metadata.unresolved_calls`.
Lời gọi phương thức (`calc.add()`) do `cross_repo_calls` nối, kiểu trùng do `cross_repo_types` nối.
Lời gọi tên trần (`formatSum()`, `new Calculator()`) thì vendor không xử lý, nên NexGraph thêm một lượt:
chỉ nối khi câu import trong tệp gọi lấy đúng tên đó từ đúng package của dự án đích (khớp tên chính xác,
hoặc đường dẫn con `pkg/...`), và tên là duy nhất ở đó.
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

import networkx as nx

from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.analysis.global_graph.store import GlobalStore
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.analysis.query.source_policy import safe_project_path
from nexgraph_engine.core.schema.db import SchemaOutdatedError, SchemaVersionError, open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectInfo, ProjectRegistry

CLASS_KINDS = ("class", "mixin", "enum", "widget", "screen")
SYMBOL_KINDS = (*CLASS_KINDS, "function", "method")
# Ngôn ngữ của NexGraph -> khoá `_LANG_SUFFIXES` của cross_repo_calls. C# bỏ qua: lượt C# của vendor cần
# namespace/using mà CSDL không lưu, nên mọi lời gọi C# đều bị loại.
_VENDOR_LANG = {"typescript": "typescript", "javascript": "typescript", "java": "java", "kotlin": "kotlin",
                "go": "go", "swift": "swift", "php": "php", "cpp": "cpp", "c": "cpp", "objc": "objc"}
_IDENT = re.compile(r"[A-Za-z_$][\w$]*")
# Ngôn ngữ mà thư mục của tệp gần như là namespace (package Java/Kotlin/Go, PSR-4 của PHP): chỉ những ngôn ngữ
# này được nối `same_type_as`. TS/JS/Dart/Python không có namespace nên dự án cùng template sẽ trùng giả.
_NAMESPACE_BY_DIR = frozenset({"java", "kotlin", "go", "php"})
_JS = frozenset({"typescript", "javascript"})
_JS_IMPORT = re.compile(r"""\bimport\s+(?:type\s+)?([^'";]*?)\s*\bfrom\s*['"]([^'"]+)['"]""", re.S)
_JS_REQUIRE = re.compile(r"""\b(?:const|let|var)\s+(\{[^}]*\})\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)""")
_PY_FROM = re.compile(r"^[ \t]*from\s+([\w.]+)\s+import\s+(\([^)]*\)|[^\n#]+)", re.M)
_TOML_PKG_NAME = re.compile(r'(?m)^\s*name\s*=\s*["\']([^"\']+)["\']')
_YAML_PKG_NAME = re.compile(r"(?m)^\s*name\s*:\s*([A-Za-z0-9_.\-/]+)")
_ROUTE_QNAME_RE = re.compile(r"^__route__([A-Z]+)__(.+)$")
_PARAM_SEG_RE = re.compile(r"(?:\{[^}]*\}|:[\w-]+|<[^>]+>|\$\{[^}]+\})")
_GENERIC_HTTP_PATHS = frozenset({"/", "/health", "/healthz", "/ping", "/status", "/ready", "/live", "/metrics"})
_API_PREFIX_RE = re.compile(r"^/(?:api(?:/v\d+)?|v\d+)(?=/|$)", re.IGNORECASE)
_HTTP_VER_PREFIX_RE = re.compile(r"^/(?:api/)?(v\d+(?:\.\d+)?)(?=/|$)", re.IGNORECASE)
_MAX_SOURCE = 1024 * 1024
_MAX_GRAPH_JSON = 256 * 1024 * 1024  # graph.json lớn hơn: bỏ nhánh vendor, không giữ khoá relink lâu
_LOCK = threading.Lock()  # một lần relink tại một thời điểm trong tiến trình


@dataclass
class Member:
    project_id: str
    info: ProjectInfo
    conn: sqlite3.Connection


def gid(pid: str, node_id: str) -> str:
    return f"{pid}::{node_id}"


def split_gid(value: str) -> tuple[str, str]:
    pid, _, node_id = value.partition("::")
    return pid, node_id


@contextmanager
def open_members(data_dir: Path, registry: ProjectRegistry, project_ids: list[str] | None = None
                 ) -> Iterator[tuple[list[Member], list[str]]]:
    """Mở chỉ đọc CSDL của các thành viên còn dùng được; trả kèm danh sách id bị bỏ qua.

    Bỏ qua: dự án đã gỡ khỏi app, mất thư mục, chưa index xong, CSDL hỏng hoặc khác phiên bản.
    """
    ids = [pid for pid, _ in GlobalStore(data_dir).members(read_only=True)]
    if project_ids is not None:
        wanted = set(project_ids)
        ids = [pid for pid in ids if pid in wanted]
    members, skipped = [], []
    try:
        for pid in ids:
            info = registry.get(pid)
            if info is None or not info.path.is_dir() or not info.graph_db.is_file():
                skipped.append(pid)
                continue
            try:
                conn = open_graph_db(info.graph_db, read_only=True)
            except (sqlite3.Error, OSError, SchemaOutdatedError, SchemaVersionError):
                skipped.append(pid)
                continue
            if not GraphStore(conn).has_published_graph():
                conn.close()
                skipped.append(pid)
                continue
            members.append(Member(pid, info, conn))
        yield members, skipped
    finally:
        for m in members:
            m.conn.close()


def package_names(root: Path) -> set[str]:
    """Tên mà dự án khác dùng để import dự án này: `package.json`, `pyproject.toml`, `pubspec.yaml`, hoặc tên thư mục."""
    names: set[str] = set()
    pkg_json = root / "package.json"
    if pkg_json.is_file():
        try:
            name = json.loads(pkg_json.read_text(encoding="utf-8")).get("name")
            if isinstance(name, str) and name.strip():
                names.add(name.strip())
        except (OSError, ValueError, AttributeError):
            pass
    pyproject = root / "pyproject.toml"
    if pyproject.is_file():
        try:
            m = _TOML_PKG_NAME.search(pyproject.read_text(encoding="utf-8", errors="replace"))
            if m:
                raw = m.group(1).strip()
                names.add(raw)
                names.add(raw.replace("-", "_"))
        except OSError:
            pass
    pubspec = root / "pubspec.yaml"
    if pubspec.is_file():
        try:
            m = _YAML_PKG_NAME.search(pubspec.read_text(encoding="utf-8", errors="replace"))
            if m:
                names.add(m.group(1).strip())
        except OSError:
            pass
    if not names:
        names.add(root.name)
    return names


def _module_matches(module: str, name: str, js: bool) -> bool:
    """Khớp chính xác, hoặc đường dẫn con của package (`utils/date`, `@scope/pkg/x`, `pyutils.core`)."""
    return module == name or module.startswith(name + ("/" if js else "."))


def _split_names(clause: str) -> dict[str, str]:
    """`a, b as c` -> {tên cục bộ: tên được export}."""
    out = {}
    for part in clause.strip().strip("{}()").replace("\n", " ").split(","):
        words = part.split()
        if words[:1] == ["type"]:
            words = words[1:]
        if len(words) == 1 and _IDENT.fullmatch(words[0]):
            out[words[0]] = words[0]
        elif len(words) == 3 and words[1] == "as":
            out[words[2]] = words[0]
    return out


def imported_names(text: str, language: str) -> dict[str, tuple[str, str]]:
    """Tên cục bộ -> (module, tên được export) theo các câu import có tên (bỏ import mặc định và `* as ns`)."""
    out: dict[str, tuple[str, str]] = {}
    if language in _JS:
        pairs = [(clause[clause.index("{"):], module) for clause, module in _JS_IMPORT.findall(text) if "{" in clause]
        pairs += [(clause, module) for clause, module in _JS_REQUIRE.findall(text)]
    elif language == "python":
        pairs = [(clause, module) for module, clause in _PY_FROM.findall(text)]
    else:
        return out
    for clause, module in pairs:
        if "}" in clause:
            clause = clause[:clause.index("}") + 1]
        for local, exported in _split_names(clause).items():
            out[local] = (module, exported)
    return out


def _read_source(root: Path, rel: str) -> str:
    try:
        path = safe_project_path(root, rel)
        if not path.is_file() or path.stat().st_size > _MAX_SOURCE:
            return ""
        return path.read_text(encoding="utf-8", errors="replace")
    except (ApiError, OSError):
        return ""  # tệp ngoài dự án (nguồn từ URL) hoặc đã mất


def _vendor_member_graph(m: Member) -> nx.Graph | None:
    """Graph thành viên lấy thẳng từ `.nexgraph/graph.json` khi dự án được lập chỉ mục bằng pipeline vendor.

    Đường pipeline không ghi `tham_chieu_chua_phan_giai`/`kieu_bien` và nối lớp→method bằng `CONTAINS`, nên
    graph dựng từ CSDL không có gì cho hai lượt vendor. graph.json thì có sẵn `metadata.unresolved_calls`,
    `_callable_class` và cạnh `method`. Chỉ giữ nút symbol còn trong CSDL (id CSDL = `<id vendor>#<loại>`),
    khoá nút theo id CSDL để cạnh ghi ra khớp `nut.id_nut`. Tệp, ngôn ngữ và `namespace` lấy từ CSDL như nhánh
    cũ (đường dẫn POSIX cả trên Windows; `same_type_as` chỉ cho ngôn ngữ có namespace theo thư mục).
    `None` khi không có graph.json, tệp quá lớn hoặc không khớp.
    """
    from nexgraph_engine.core.schema.db import UnsafeDatabasePathError, ensure_safe_nexgraph_path
    from nexgraph_engine.indexing.index.pipeline_state import built_with_legacy

    storage_dir = m.info.graph_db.parent if m.info.storage == "app_dir" else None
    if built_with_legacy(m.info.path, out_dir=storage_dir):
        return None
    try:
        if storage_dir is not None:
            path = storage_dir / "graph.json"
            if storage_dir.is_symlink() or path.is_symlink():
                return None
        else:
            path = ensure_safe_nexgraph_path(m.info.path, "graph.json")
        if not path.is_file() or path.stat().st_size > _MAX_GRAPH_JSON:
            return None
    except (OSError, UnsafeDatabasePathError):
        return None
    marks = ",".join("?" * len(SYMBOL_KINDS))
    db_rows = {r["id_nut"].rpartition("#")[0]: r for r in m.conn.execute(
        "SELECT n.id_nut, n.loai_nut, t.duong_dan_tuong_doi AS tep, t.ngon_ngu FROM nut n"
        f" JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.loai_nut IN ({marks})", SYMBOL_KINDS) if "#" in r["id_nut"]}
    if not db_rows:
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    pid, G, keys = m.project_id, nx.Graph(), {}
    for n in data.get("nodes") or ():
        if not isinstance(n, dict) or n.get("id") not in db_rows:
            continue
        row = db_rows[n["id"]]
        keys[n["id"]] = gid(pid, row["id_nut"])
        metadata = dict(n["metadata"]) if isinstance(n.get("metadata"), dict) else {}
        metadata.pop("namespace", None)
        if row["loai_nut"] in CLASS_KINDS and row["ngon_ngu"] in _NAMESPACE_BY_DIR:
            metadata["namespace"] = str(PurePosixPath(row["tep"]).parent)
        # C#: lượt vendor cần namespace/using mà CSDL không lưu (xem `_VENDOR_LANG`), nên bỏ như nhánh cũ.
        calls = [{**c, "file": row["tep"], "line": _line(c.get("line"))}
                 for c in metadata.pop("unresolved_calls", None) or ()
                 if isinstance(c, dict) and row["ngon_ngu"] in _VENDOR_LANG and c.get("lang") != "csharp"]
        if calls:
            metadata["unresolved_calls"] = calls
        G.add_node(keys[n["id"]], label=n.get("label"), source_file=row["tep"], repo=pid, local_id=row["id_nut"],
                   _callable_class=bool(n.get("_callable_class")), source_location=n.get("source_location"),
                   metadata=metadata)
    if not keys:
        return None
    for e in data.get("links") or data.get("edges") or ():
        if isinstance(e, dict) and e.get("source") in keys and e.get("target") in keys:
            G.add_edge(keys[e["source"]], keys[e["target"]], relation=e.get("relation"))
    return G


def _line(value) -> int | None:
    """`L7` hoặc `7` -> 7 (vendor ghi dòng dạng chuỗi `L<số>`)."""
    text = str(value or "").removeprefix("L")
    return int(text) if text.isdigit() else None


def _top_level(c: sqlite3.Connection) -> dict[str, list[str]]:
    """Tên trần -> nút hàm/lớp cấp cao nhất (không lồng): đích của lượt import tên trần."""
    marks = ",".join("?" * len(("function", *CLASS_KINDS)))
    top: dict[str, list[str]] = defaultdict(list)
    for r in c.execute("SELECT n.id_nut, n.nhan, n.ten_day_du, t.duong_dan_tuong_doi FROM nut n"
                       f" JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.loai_nut IN ({marks})", ("function", *CLASS_KINDS)):
        # Đường cũ: `ten_day_du == nhan`. Pipeline: `ten_day_du == "<tệp>::<nhãn vendor>"`, nhãn kiểu `formatSum()`.
        if r[2] == r[1] or r[2] == f"{r[3]}::{r[1]}":
            name = r[1].removesuffix("()").lstrip(".")
            if _IDENT.fullmatch(name):
                top[name].append(r[0])
    return top


def _caller_at_line(line_no: int, sym_spans: list[tuple[str, int, int | None]], fallback_caller: str) -> str:
    best = fallback_caller
    best_span = 10**9
    for nid, ls, le in sym_spans:
        end = le if le is not None else ls
        if ls <= line_no <= end and (end - ls) < best_span:
            best = nid
            best_span = end - ls
    return best


def _scan_vendor_bare_imports(m: Member) -> tuple[dict[str, dict[str, tuple[str, str]]], list[tuple[str, str, str, int, str]]]:
    """[ENG-global-import] Quét import & lời gọi tên trần trên repo dùng pipeline/unified (khi không có `tham_chieu_chua_phan_giai`)."""
    c = m.conn
    imported: dict[str, dict[str, tuple[str, str]]] = {}
    bare: list[tuple[str, str, str, int, str]] = []
    file_rows = c.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu FROM tep"
        " WHERE ngon_ngu IN ('typescript', 'javascript', 'python')"
        " ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    for ma_tep, rel, lang in file_rows:
        text = _read_source(m.info.path, rel)
        if not text:
            continue
        imp = {
            local: (mod, exp)
            for local, (mod, exp) in imported_names(text, lang).items()
            if not mod.startswith(".")
        }
        if not imp:
            continue
        imported[rel] = imp
        sym_spans = [
            (str(r[0]), int(r[1]), int(r[2]) if r[2] is not None else None)
            for r in c.execute(
                "SELECT id_nut, dong_bat_dau, dong_ket_thuc FROM nut"
                " WHERE ma_tep = ? AND loai_nut IN ('function', 'method', 'class', 'widget', 'screen')"
                " AND dong_bat_dau IS NOT NULL ORDER BY dong_bat_dau ASC, ma_nut ASC",
                (ma_tep,),
            ).fetchall()
        ]
        file_row = c.execute(
            "SELECT id_nut FROM nut WHERE ma_tep = ? AND loai_nut = 'file' LIMIT 1",
            (ma_tep,),
        ).fetchone()
        fallback_caller = file_row[0] if file_row else (sym_spans[0][0] if sym_spans else None)
        if not fallback_caller:
            continue

        lines = text.splitlines()
        seen_calls: set[tuple[str, str]] = set()
        for local in imp:
            pat = re.compile(rf"(?<![\w.])(?:new\s+)?{re.escape(local)}\s*\(")
            for idx, line_text in enumerate(lines, 1):
                stripped = line_text.lstrip()
                if stripped.startswith(("import ", "from ", "//", "#")):
                    continue
                if pat.search(line_text):
                    caller_id = _caller_at_line(idx, sym_spans, fallback_caller)
                    if (caller_id, local) not in seen_calls:
                        seen_calls.add((caller_id, local))
                        bare.append((caller_id, local, rel, idx, lang))
    return imported, bare


def member_graph(m: Member) -> tuple[nx.Graph, dict]:
    """Graph gọn của một thành viên cho lượt vendor, kèm dữ kiện cho lượt import (`imports`, `bare`, `top`)."""
    c, pid = m.conn, m.project_id
    if not c.execute("SELECT 1 FROM tham_chieu_chua_phan_giai LIMIT 1").fetchone():
        vendor = _vendor_member_graph(m)
        if vendor is not None:  # lập chỉ mục bằng pipeline: vẫn quét import tên trần ([ENG-global-import])
            v_imported, v_bare = _scan_vendor_bare_imports(m)
            return vendor, {"imported": v_imported, "bare": v_bare, "top": _top_level(c)}
    G = nx.Graph()
    marks = ",".join("?" * len(SYMBOL_KINDS))
    rows = c.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, t.duong_dan_tuong_doi AS tep, t.ngon_ngu"
        f" FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.loai_nut IN ({marks})", SYMBOL_KINDS).fetchall()
    by_pk = {r["ma_nut"]: r for r in rows}
    top: dict[str, list[str]] = defaultdict(list)  # tên trần -> nút cấp cao nhất (hàm/lớp không lồng)
    for r in rows:
        is_class = r["loai_nut"] in CLASS_KINDS
        # Không có namespace trong CSDL: dùng thư mục của tệp, nên chỉ kiểu cùng tên ở cùng đường dẫn mới nối.
        namespaced = is_class and r["ngon_ngu"] in _NAMESPACE_BY_DIR
        G.add_node(gid(pid, r["id_nut"]), label=r["nhan"], source_file=r["tep"], repo=pid, local_id=r["id_nut"],
                   _callable_class=is_class,
                   metadata={"namespace": str(PurePosixPath(r["tep"]).parent)} if namespaced else {})
        if r["loai_nut"] in ("function", *CLASS_KINDS) and r["ten_day_du"] == r["nhan"]:
            top[r["nhan"]].append(r["id_nut"])

    parent: dict[int, int] = {}
    for a, b in c.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'DEFINES'"):
        parent[b] = a
        if a in by_pk and b in by_pk and by_pk[a]["loai_nut"] in CLASS_KINDS and by_pk[b]["loai_nut"] == "method":
            G.add_edge(gid(pid, by_pk[a]["id_nut"]), gid(pid, by_pk[b]["id_nut"]), relation="method")

    types: dict[tuple[int, str], str] = {(r[0], r[1]): r[2] for r in c.execute("SELECT ma_nut, ten, kieu FROM kieu_bien")}

    def receiver_type(pk: int, recv: str) -> str | None:
        cur: int | None = pk
        seen: set[int] = set()
        while cur is not None and cur not in seen:  # khai báo ở hàm, rồi lớp chứa, rồi tệp
            seen.add(cur)
            if (cur, recv) in types:
                found = _IDENT.match(types[(cur, recv)])
                return found.group(0) if found else None
            cur = parent.get(cur)
        return recv if recv[:1].isupper() else None  # gọi tĩnh `Calculator.create()`

    bare: list[tuple[str, str, str, int, str]] = []  # (id nút gọi, tên, tệp, dòng, ngôn ngữ)
    for r in c.execute(
            "SELECT t.ma_nut_nguon, t.ten_tham_chieu, t.loai_tham_chieu, t.dong, n.id_nut, f.duong_dan_tuong_doi AS tep,"
            " f.ngon_ngu FROM tham_chieu_chua_phan_giai t JOIN nut n ON n.ma_nut = t.ma_nut_nguon"
            " JOIN tep f ON f.ma_tep = n.ma_tep WHERE t.trang_thai = 'that_bai' AND t.loai_tham_chieu IN ('CALLS', 'IMPORTS')"):
        if r["loai_tham_chieu"] == "IMPORTS":
            continue
        name = r["ten_tham_chieu"]
        if "." not in name:
            bare.append((r["id_nut"], name, r["tep"], r["dong"], r["ngon_ngu"]))
            continue
        lang = _VENDOR_LANG.get(r["ngon_ngu"])
        recv, _, callee = name.rpartition(".")
        rtype = receiver_type(r["ma_nut_nguon"], recv.rpartition(".")[2]) if lang else None
        node = gid(pid, r["id_nut"])
        if rtype and callee and node in G:
            G.nodes[node]["metadata"].setdefault("unresolved_calls", []).append(
                {"lang": lang, "receiver_type": rtype, "callee": callee, "file": r["tep"], "line": r["dong"]})
    imported = {file: imported_names(_read_source(m.info.path, file), lang)
                 for file, lang in {(b[2], b[4]) for b in bare} if lang in _JS or lang == "python"}
    return G, {"imported": imported, "bare": bare, "top": top}


def _row(
    src: str,
    dst: str,
    type_: str,
    sub: str,
    score: float,
    file: str | None,
    line,
    *,
    confidence: str = "INFERRED",
) -> dict:
    (sp, sn), (dp, dn) = split_gid(src), split_gid(dst)
    return {"du_an_nguon": sp, "id_nut_nguon": sn, "du_an_dich": dp, "id_nut_dich": dn, "loai_canh": type_,
            "loai_con": sub, "muc_tin_cay": confidence, "diem_tin_cay": score, "tep_bang_chung": file or None,
            "dong_bang_chung": line if isinstance(line, int) and line >= 1 else None}


def _canon_http_path(raw: str) -> str:
    path = raw.strip().split("?", 1)[0].split("#", 1)[0]
    path = re.sub(r"^https?://[^/]+", "", path, flags=re.IGNORECASE)
    if not path.startswith("/"):
        path = "/" + path
    path = re.sub(r"/{2,}", "/", path)
    path = _PARAM_SEG_RE.sub("{}", path)
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/")
    return path.lower()


def _parse_route_key(qname: str, label: str) -> tuple[str, str] | None:
    m = _ROUTE_QNAME_RE.match(qname or "")
    if m:
        return m.group(1).upper(), _canon_http_path(m.group(2))
    parts = (label or "").strip().split(None, 1)
    if len(parts) == 2 and parts[0].isalpha():
        return parts[0].upper(), _canon_http_path(parts[1])
    if parts and parts[0].startswith("/"):
        return "ANY", _canon_http_path(parts[0])
    return None


def _strip_api_prefix(path: str) -> str:
    stripped = _API_PREFIX_RE.sub("", path)
    return stripped if stripped.startswith("/") else ("/" + stripped if stripped else "/")


def _methods_compatible(caller_method: str, handler_method: str) -> bool:
    return caller_method == handler_method or caller_method == "ANY" or handler_method == "ANY"


def _extract_http_version(path: str) -> str | None:
    m = _HTTP_VER_PREFIX_RE.match(path)
    return m.group(1).lower() if m else None


def _match_http_handlers(
    src_pid: str,
    c_method: str,
    c_path: str,
    handlers_by_repo: dict[str, list[tuple[str, str, str]]],
) -> tuple[float, list[tuple[str, str]]] | None:
    c_stripped = _strip_api_prefix(c_path)
    c_segs = [s for s in c_stripped.split("/") if s]
    c_ver = _extract_http_version(c_path)
    tier1: dict[tuple[str, str], None] = {}
    tier2: dict[tuple[str, str], None] = {}
    tier3: dict[tuple[str, str], None] = {}

    for dst_pid, handlers in handlers_by_repo.items():
        if dst_pid == src_pid:
            continue
        for handler_id, h_method, h_path in handlers:
            if not _methods_compatible(c_method, h_method):
                continue
            h_ver = _extract_http_version(h_path)
            if c_ver is not None and h_ver is not None and c_ver != h_ver:
                continue
            key = (dst_pid, handler_id)
            if h_path == c_path:
                if c_method != "ANY" and h_method == c_method and c_path not in _GENERIC_HTTP_PATHS:
                    tier1[key] = None
                else:
                    tier2[key] = None
                continue
            h_stripped = _strip_api_prefix(h_path)
            if h_stripped == c_stripped and c_stripped != "/":
                tier2[key] = None
                continue
            h_segs = [s for s in h_stripped.split("/") if s]
            if (
                len(c_segs) >= 2
                and len(h_segs) == len(c_segs)
                and c_segs[0] == h_segs[0]
                and all(a == b or a == "{}" or b == "{}" for a, b in zip(c_segs, h_segs, strict=True))
            ):
                tier3[key] = None

    if tier1:
        return 0.9, list(tier1)
    if tier2:
        return 0.7, list(tier2)
    if tier3:
        return 0.55, list(tier3)
    return None


def link_http_routes(members: list[Member]) -> list[dict]:
    """Nối `caller --HTTP_CALLS--> route` ở repo A với `handler --HANDLES--> route` ở repo B (W2.6).

    - Caller-local floor: nếu chính repo A đã có handler cục bộ cho `(method, path)`, không nối xuyên repo.
    - Xếp hạng độ tin cậy 3 tầng: `0.9` (khớp exact method + path cụ thể), `0.7` (method ANY / route chung như
      `/health` / khớp sau khi bỏ tiền tố `/api/v1`), `0.55` (khớp cùng hậu tố phân đoạn chuẩn hoá).
    - Nhiều backend cùng phục vụ một route (`k > 1`): nhân `min(1, 1/k)` và đánh `muc_tin_cay = 'AMBIGUOUS'`.
    """
    handlers_by_repo: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
    local_handled: dict[str, set[tuple[str, str]]] = defaultdict(set)
    local_handled_paths: dict[str, set[str]] = defaultdict(set)
    callers_by_repo: dict[str, list[tuple[str, str, str, str | None, int | None]]] = defaultdict(list)

    for m in members:
        for r in m.conn.execute(
            "SELECT nh.id_nut, nr.ten_day_du, nr.nhan FROM canh h"
            " JOIN nut nh ON nh.ma_nut = h.ma_nut_nguon"
            " JOIN nut nr ON nr.ma_nut = h.ma_nut_dich"
            " WHERE h.loai_canh = 'HANDLES' AND nr.loai_nut = 'route'"
        ):
            parsed = _parse_route_key(r[1], r[2])
            if parsed is None:
                continue
            method, path = parsed
            handlers_by_repo[m.project_id].append((r[0], method, path))
            local_handled[m.project_id].add((method, path))
            local_handled_paths[m.project_id].add(path)

        for r in m.conn.execute(
            "SELECT nc.id_nut, nr.ten_day_du, nr.nhan, t.duong_dan_tuong_doi, c.dong_bang_chung FROM canh c"
            " JOIN nut nc ON nc.ma_nut = c.ma_nut_nguon"
            " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = nc.ma_tep"
            " WHERE c.loai_canh = 'HTTP_CALLS' AND nr.loai_nut = 'route'"
        ):
            parsed = _parse_route_key(r[1], r[2])
            if parsed is None:
                continue
            method, path = parsed
            callers_by_repo[m.project_id].append((r[0], method, path, r[3], r[4]))

    rows: list[dict] = []
    for src_pid, calls in callers_by_repo.items():
        for caller_id, c_method, c_path, c_file, c_line in calls:
            if (c_method, c_path) in local_handled[src_pid] or (
                c_method == "ANY" and c_path in local_handled_paths[src_pid]
            ):
                continue
            found = _match_http_handlers(src_pid, c_method, c_path, handlers_by_repo)
            if found is None:
                continue
            base, matched = found
            k = len(matched)
            score = round(base * min(1.0, 1.0 / k), 4)
            conf = "AMBIGUOUS" if k > 1 else "INFERRED"
            for dst_pid, handler_id in sorted(matched):
                rows.append(
                    _row(
                        gid(src_pid, caller_id),
                        gid(dst_pid, handler_id),
                        "HTTP_CALLS",
                        "http_route",
                        score,
                        c_file,
                        c_line,
                        confidence=conf,
                    )
                )
    return rows


def compute_links(members: list[Member]) -> list[dict]:
    from nexgraph_engine.adapters.graphify.serve import CROSS_REPO_CALL_MARKER, link_cross_repo_member_calls
    from nexgraph_engine.adapters.graphify.serve import SHARED_TYPE_RELATION, link_shared_type_declarations

    merged = nx.Graph()
    facts: dict[str, dict] = {}
    for m in members:
        G, facts[m.project_id] = member_graph(m)
        merged.update(G)  # id đã có tiền tố dự án nên không đụng nhau
    link_shared_type_declarations(merged)
    link_cross_repo_member_calls(merged)

    rows = []
    for _u, _v, d in merged.edges(data=True):
        if d.get(CROSS_REPO_CALL_MARKER):
            rows.append(_row(d["_src"], d["_tgt"], "CALLS", "member_call", d.get("confidence_score", 0.85),
                             d.get("source_file"), d.get("source_location")))
        elif d.get("relation") == SHARED_TYPE_RELATION:
            rows.append(_row(d["_src"], d["_tgt"], "REFERENCES", "same_type_as", d.get("confidence_score", 0.85),
                             d.get("source_file"), None))

    names = {m.project_id: package_names(m.info.path) for m in members}
    for m in members:
        f = facts[m.project_id]
        for caller, name, file, line, lang in f["bare"]:
            found = f["imported"].get(file, {}).get(name)
            if found is None:
                continue
            module, exported = found
            targets = [(pid, nid) for pid, ns in names.items() if pid != m.project_id
                       and any(_module_matches(module, n, lang in _JS) for n in ns)
                       for nid in facts[pid]["top"].get(exported, ())]
            if len(targets) == 1:  # một định nghĩa duy nhất trong package được import, như vendor
                rows.append(_row(gid(m.project_id, caller), gid(*targets[0]), "CALLS", "import_symbol", 0.7, file, line))
    rows.extend(link_http_routes(members))
    return rows


def relink(data_dir: Path, registry: ProjectRegistry) -> dict:
    """Tính lại toàn bộ cạnh liên repo và ghi đè vào global.db."""
    with _LOCK:
        with open_members(data_dir, registry) as (members, skipped):
            rows = compute_links(members)
        return {"edges": GlobalStore(data_dir).replace_edges(rows), "skipped": skipped}


def cross_repo_edges(data_dir: Path, project_id: str, node_ids: list[str]) -> list[dict]:
    """Cạnh liên repo chạm `node_ids` của `project_id`, cả hai chiều, chưa lọc. Chỉ đọc.

    Mỗi mục: `{project_id, node_id}` là đầu ở repo khác, `via` là nút của `project_id`, `direction` = `in`
    (repo khác trỏ tới `via`) hoặc `out`, kèm `type, subtype, file, line`.
    """
    wanted = set(node_ids)
    out = []
    for e in GlobalStore(data_dir).edges(read_only=True):
        for here, there, direction in (("dich", "nguon", "in"), ("nguon", "dich", "out")):
            if e[f"du_an_{here}"] == project_id and e[f"id_nut_{here}"] in wanted:
                out.append({"project_id": e[f"du_an_{there}"], "node_id": e[f"id_nut_{there}"],
                            "via": e[f"id_nut_{here}"], "direction": direction, "type": e["loai_canh"],
                            "subtype": e["loai_con"], "file": e["tep_bang_chung"], "line": e["dong_bang_chung"]})
    return out


def visible_cross_repo(data_dir: Path, project_id: str, entries: list[dict], *, for_model: bool = True) -> list[dict]:
    """Giữ mục liên repo (dạng của `cross_repo_edges`/`cross_repo_impact`) mà cả hai đầu còn tồn tại.

    `for_model=True` (MCP, review PR gửi cho AI): thêm điều kiện cả hai đầu đều được `SourcePolicy` của dự án
    tương ứng cho phép (mẫu loại trừ + .gitignore), để nút đã loại khỏi AI không lộ qua repo bên kia.
    Dự án đã gỡ hay không mở được thì mục bị bỏ.
    """
    active_ids = {pid for pid, _ in GlobalStore(data_dir).members(read_only=True)}
    if project_id not in active_ids:
        return []
    registry = ProjectRegistry(data_dir, read_only=True)
    opened: dict[str, tuple[sqlite3.Connection, GraphStore, ModelGraph | None] | None] = {}

    def allows(pid: str, node_id: str) -> bool:
        if pid not in active_ids:
            return False
        if pid not in opened:
            opened[pid] = None
            try:
                info = registry.get(pid)
                if info is not None and info.path.is_dir():
                    conn = open_graph_db(info.graph_db, read_only=True)
                    store = GraphStore(conn)
                    opened[pid] = (conn, store, ModelGraph(store, info.path) if for_model else None)
            except (sqlite3.Error, OSError, SchemaOutdatedError, SchemaVersionError, ApiError):
                pass
        entry = opened[pid]
        if entry is None:
            return False
        _, store, model = entry
        try:
            return store.get_node(node_id) is not None and (model is None or model.allows_node(node_id))
        except ApiError:  # .gitignore không đọc được: coi như bị loại
            return False

    try:
        return [e for e in entries if allows(project_id, e["via"]) and allows(e["project_id"], e["node_id"])]
    finally:
        for item in opened.values():
            if item is not None:
                item[0].close()


def cross_repo_impact(data_dir: Path, project_id: str, node_ids: list[str]) -> list[dict]:
    """Nút ở repo khác phụ thuộc vào `node_ids` của `project_id` (cho review PR, W7). Chỉ đọc.

    Trả `[{project_id, node_id, via, direction, type, subtype, file, line}]`: `node_id` ở repo `project_id`
    khác gọi (hoặc cùng kiểu với) `via`. Bỏ cạnh có đầu không còn tồn tại. Chưa lọc theo nguồn bị loại
    khỏi AI: trước khi gửi cho model, gọi thêm `visible_cross_repo(data_dir, project_id, hits)`.
    """
    hits = [e for e in cross_repo_edges(data_dir, project_id, node_ids)
            if e["direction"] == "in" or e["subtype"] == "same_type_as"]
    return visible_cross_repo(data_dir, project_id, hits, for_model=False)
