"""Danh mục HTTP routes & sơ đồ tuần tự end-to-end (Client → Route → Handler → Service → Repo → DB).

- Không import sibling `analysis/*` (`overview`, `export`, `flows`, `db`) để giữ 0 vòng phụ thuộc.
- Hỗ trợ route chạm 0 bảng DB (Blocker 4).
- Áp dụng `keep_file` (`SourcePolicy`) trên route, handler, client, bước trung gian và bảng DB.
"""
from __future__ import annotations

import posixpath
import re
import sqlite3
from collections import Counter, deque
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.indexing.index.source_state import _git_head
from nexgraph_engine.indexing.routes.client_http import extract_client_http_calls
from nexgraph_engine.indexing.routes.server_http import parse_route_middleware_signature
from nexgraph_engine.storage.store.db_store import DbStore, DbTableRecord
from nexgraph_engine.storage.store.graph_store import GraphStore

COMPACT_LIFELINES = 6
COMPACT_MESSAGES = 16
MAX_CALL_DEPTH = 6
MAX_CALL_STEPS = 40
_MAX_HOPS_TABLES = 3
_MAX_FILE_BYTES = 1_000_000
_WEAK_SCORE = 0.8
_OP_ORDER = "CRUDW"
_SUBTYPE_KIND = {"reads_table": "read", "writes_table": "write", "migrates_table": "migrate"}

SUPPORTED_FRAMEWORKS: tuple[str, ...] = (
    "NestJS",
    "Express",
    "Fastify",
    "Hono",
    "FastAPI",
    "Flask",
    "ASP.NET Core",
    "Spring Boot",
    "Go HTTP",
    "OpenAPI",
)

_FRAMEWORK_LABELS: dict[str, str] = {
    "nestjs": "NestJS",
    "express": "Express",
    "fastify": "Fastify",
    "hono": "Hono",
    "fastapi": "FastAPI",
    "flask": "Flask",
    "aspnet": "ASP.NET Core",
    "spring": "Spring Boot",
    "go_http": "Go HTTP",
    "openapi": "OpenAPI",
}

_MIDDLEWARE_SUBTYPES = ("useguards", "useinterceptors", "usepipes", "usefilters", "middleware", "guard", "depends", "auth")
_MIDDLEWARE_NAME_RE = re.compile(r"(?:Guard|Middleware|Interceptor|Filter|Pipe)$", re.IGNORECASE)
_MIDDLEWARE_FN_RE = re.compile(r"^(?:require_|verify_|check_auth|authenticate|authorize)", re.IGNORECASE)
_DTO_EXPLICIT_SUFFIX_RE = re.compile(
    r"(?:Dto|DTO|Request|Req|Input|Payload|Body|Schema|Command|Query|Params)$"
)
_INJECTED_DEP_SUFFIX_RE = re.compile(
    r"(?:Service|Repository|Controller|Manager|UseCase|Gateway|Adapter|Client|Provider|"
    r"Factory|Helper|Config|Logger|Module|Guard|Interceptor|Filter|Pipe|"
    r"Options|Props|Deps|Dependencies|Context|Registry|Store|Database|Db|Router|Server|App|Env)$",
    re.IGNORECASE,
)
_ROUTE_REG_FN_RE = re.compile(
    r"^(?:register|mount|setup|configure|attach|bind|wire|init|create)[A-Z_].*(?:Routes?|Router|Endpoints?|Api|Handlers?)$",
    re.IGNORECASE,
)
_NEXT_PAGE_LAYOUT_FILE_RE = re.compile(
    r"(?:^|/)app(?:/[^/]+)*/(?:page|layout|loading|error|not-found|template|default)\.[cm]?[jt]sx?$",
    re.IGNORECASE,
)
_BODY_LESS_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

_NEST_MW_DEC_RE = re.compile(r"@(?:UseGuards|UseInterceptors|UsePipes|UseFilters|Roles|Auth|Authorize|PreAuthorize)\s*\(([^)\n]*)\)")
_PY_MW_DEC_RE = re.compile(r"@(?:login_required|permission_required|auth_required|require_auth)\b")
_FASTAPI_DEPENDS_RE = re.compile(r"\bDepends\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)")
_EXPRESS_ROUTE_ARGS_RE = re.compile(r"\.(?:get|post|put|patch|delete|head|options|all)\s*\(\s*['\"`][^'\"`]+['\"`]\s*,([^)\n]+)\)")
_CLASS_HEADER_RE = re.compile(r"\bclass\s+[A-Za-z_][A-Za-z0-9_]*")
_PY_RESP_MODEL_RE = re.compile(r"\bresponse_model\s*=\s*([A-Za-z_][A-Za-z0-9_]*)")
_TS_PARAM_TYPE_RE = re.compile(r":\s*([A-Z][A-Za-z0-9_]*(?:<[^>\n]+>)?)")
_TS_RET_TYPE_RE = re.compile(r"\)\s*:\s*(?:Promise\s*<\s*|Observable\s*<\s*)?([A-Z][A-Za-z0-9_]*)")
_PY_RET_TYPE_RE = re.compile(r"\)\s*->\s*(?:list\s*\[\s*|Optional\s*\[\s*)?([A-Z][A-Za-z0-9_]*)")
_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")

_IGNORED_TYPES = frozenset({
    "Promise", "Observable", "ResponseEntity", "Task", "ActionResult", "IActionResult",
    "HttpResponse", "Request", "Response", "NextFunction", "Req", "Res", "Headers",
    "Body", "Param", "Query", "Depends", "Optional", "List", "Dict", "Set", "Tuple",
    "Union", "Any", "Annotated", "Record", "Partial", "Required", "Readonly", "Pick", "Omit",
    "Array", "Map", "Error", "Buffer", "Date", "Object", "String", "Number", "Boolean",
    "string", "number", "boolean", "void", "any", "unknown", "never", "null", "undefined",
    "str", "int", "float", "bool", "dict", "list", "tuple", "set", "bytes", "None", "object",
    "self", "cls",
})


_NEST_APP_GUARD_RE = re.compile(r"provide\s*:\s*APP_GUARD\s*,\s*use(?:Class|Existing)\s*:\s*([A-Za-z_$][\w$]*)")
_NEST_GLOBAL_GUARDS_RE = re.compile(r"\.useGlobalGuards\s*\(([^)]*)\)")
_NEST_NEW_IDENT_RE = re.compile(r"new\s+([A-Za-z_$][\w$]*)")


def _nest_global_guards(conn: Any, reader: _FileLineReader, keep_file: Callable[[str], bool] | None) -> list[str]:
    """Guard toàn cục NestJS (`APP_GUARD` trong `*.module.ts`, `app.useGlobalGuards(new X())` trong `main.ts`)."""
    rows = conn.execute(
        "SELECT duong_dan_tuong_doi AS file FROM tep"
        " WHERE duong_dan_tuong_doi LIKE '%.module.ts' OR duong_dan_tuong_doi LIKE '%main.ts'"
        " ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    guards: list[str] = []
    for row in rows:
        rel = str(row["file"])
        if keep_file is not None and not keep_file(rel):
            continue
        lines = reader.lines(rel)
        if not lines:
            continue
        text = "\n".join(lines)
        if "APP_GUARD" not in text and "useGlobalGuards" not in text:
            continue
        for m in _NEST_APP_GUARD_RE.finditer(text):
            _add_unique_type(guards, m.group(1))
        for m in _NEST_GLOBAL_GUARDS_RE.finditer(text):
            for ident in _NEST_NEW_IDENT_RE.findall(m.group(1)):
                _add_unique_type(guards, ident)
    return guards


class _FileLineReader:
    """Đọc tệp nguồn an toàn trong `root` (mỗi tệp tối đa 1 lần)."""

    def __init__(self, root: Path) -> None:
        self._root = Path(root)
        self._cache: dict[str, list[str] | None] = {}

    def lines(self, rel_path: str | None) -> list[str] | None:
        if not rel_path:
            return None
        if rel_path not in self._cache:
            try:
                _, text = read_contained_text(self._root, rel_path, max_bytes=_MAX_FILE_BYTES)
                self._cache[rel_path] = text.splitlines()
            except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
                self._cache[rel_path] = None
        return self._cache[rel_path]

    def line(self, rel_path: str | None, lineno: int | None) -> str | None:
        if not lineno or lineno < 1:
            return None
        buf = self.lines(rel_path)
        if buf is None or lineno > len(buf):
            return None
        text = buf[lineno - 1]
        if lineno > 1 and text.lstrip().startswith("."):
            receiver = re.search(r"([A-Za-z_$][\w$]*)\s*$", buf[lineno - 2])
            if receiver:
                return receiver[1] + text
        return text


def _is_non_api_html_route(label: str, qualified_name: str, file_path: str | None) -> bool:
    """Loại các trang/layout HTML Next.js App Router và nút `__fw_route__NEXT_ROUTE__` khỏi danh mục HTTP API."""
    qname = qualified_name or ""
    if qname.startswith("__fw_route__NEXT_ROUTE__"):
        return True
    lbl = (label or "").strip().upper()
    if lbl.startswith(("PAGE ", "LAYOUT ", "NEXT_ROUTE ")):
        return True
    return bool(file_path and _NEXT_PAGE_LAYOUT_FILE_RE.search(file_path.replace("\\", "/")))


def _parse_route_identity(label: str, qualified_name: str) -> tuple[str, str, str]:
    """Trả `(method, path, route_key)` từ `ten_day_du` hoặc `nhan` của nút route."""
    qname = qualified_name or ""
    if qname.startswith("__route__"):
        rest = qname[len("__route__"):]
        meth, sep, rpath = rest.partition("__")
        if sep and meth and rpath:
            return meth.upper(), rpath, qname
    if qname.startswith("__fw_route__"):
        rest = qname[len("__fw_route__"):]
        _tag, sep, tail = rest.partition("__")
        if sep and tail:
            clean = tail if tail.startswith("/") else "/" + tail
            return "ANY", clean, f"__route__ANY__{clean}"
    parts = (label or "").strip().split(None, 1)
    if len(parts) == 2:
        meth, rpath = parts[0].upper(), parts[1]
        return meth, rpath, f"__route__{meth}__{rpath}"
    clean_path = (label or "/").strip() or "/"
    return "ANY", clean_path, f"__route__ANY__{clean_path}"


def _owners_by_pk(conn: sqlite3.Connection, pks: list[int]) -> dict[int, str]:
    unique = sorted(set(pks))
    if not unique:
        return {}
    marks = ",".join("?" * len(unique))
    rows = conn.execute(
        f"SELECT c.ma_nut_dich, p.nhan, p.ma_nut FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh IN ('CONTAINS', 'DEFINES')"
        f" AND p.loai_nut IN ('class', 'widget', 'screen') ORDER BY c.ma_canh",
        unique,
    ).fetchall()
    owners: dict[int, str] = {}
    for target_pk, owner_label, _owner_pk in rows:
        if owner_label:
            owners.setdefault(int(target_pk), str(owner_label))
    return owners


def _owner_pks_by_pk(conn: sqlite3.Connection, pks: list[int]) -> dict[int, tuple[int, str, int | None]]:
    unique = sorted(set(pks))
    if not unique:
        return {}
    marks = ",".join("?" * len(unique))
    rows = conn.execute(
        f"SELECT c.ma_nut_dich, p.ma_nut, p.nhan, p.dong_bat_dau FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        f" WHERE c.ma_nut_dich IN ({marks}) AND c.loai_canh IN ('CONTAINS', 'DEFINES')"
        f" AND p.loai_nut IN ('class', 'widget', 'screen') ORDER BY c.ma_canh",
        unique,
    ).fetchall()
    out: dict[int, tuple[int, str, int | None]] = {}
    for target_pk, opk, olabel, oline in rows:
        if olabel:
            out.setdefault(int(target_pk), (int(opk), str(olabel), oline))
    return out


def _derive_module_name(owner_name: str | None, file_path: str | None) -> str:
    if owner_name:
        return owner_name
    if not file_path:
        return "default"
    parts = file_path.split("/")
    stem = posixpath.splitext(parts[-1])[0]
    if len(parts) >= 2 and stem.lower() in {"index", "routes", "router", "urls", "app", "main"}:
        return parts[-2]
    return stem.split(".")[0] or stem


def _allowed_tables_map(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, DbTableRecord], dict[int, DbTableRecord]]:
    snap = DbStore(store.conn).load_snapshot()
    by_node_id: dict[str, DbTableRecord] = {}
    by_node_pk: dict[int, DbTableRecord] = {}
    for tbl in snap.tables:
        if tbl.file is not None:
            if tbl.file == EXTERNAL_FILE:
                continue
            if keep_file is not None and not keep_file(tbl.file):
                continue
        if tbl.node_id:
            by_node_id[tbl.node_id] = tbl
    if by_node_id:
        marks = ",".join("?" * len(by_node_id))
        for r in store.conn.execute(
            f"SELECT ma_nut, id_nut FROM nut WHERE id_nut IN ({marks})",
            list(by_node_id),
        ):
            tbl_rec = by_node_id.get(str(r["id_nut"]))
            if tbl_rec is not None:
                by_node_pk[int(r["ma_nut"])] = tbl_rec
    return by_node_id, by_node_pk


def _extract_decorators_window(lines: list[str] | None, line_start: int | None, window: int = 12) -> list[str]:
    if not lines or not line_start or line_start < 1:
        return []
    out: list[str] = []
    start_idx = max(0, line_start - 1 - window)
    end_idx = min(len(lines), line_start - 1)
    for idx in range(end_idx - 1, start_idx - 1, -1):
        stripped = lines[idx].strip()
        if not stripped:
            if out:
                break
            continue
        if stripped.startswith(("@", "[")) or stripped.endswith(")"):
            out.append(stripped)
        elif _CLASS_HEADER_RE.search(stripped):
            continue
        else:
            break
    return list(reversed(out))


def _add_unique_type(items: list[str], name: str) -> None:
    clean = name.strip()
    if clean and clean not in _IGNORED_TYPES and clean not in items:
        items.append(clean)


def _is_excluded_dep_type(name: str) -> bool:
    if _DTO_EXPLICIT_SUFFIX_RE.search(name):
        return False
    return bool(_INJECTED_DEP_SUFFIX_RE.search(name))


def _add_input_dto(items: list[str], name: str) -> None:
    clean = name.strip()
    if not clean or _is_excluded_dep_type(clean):
        return
    _add_unique_type(items, clean)


def _scan_uses_type_and_calls(
    conn: sqlite3.Connection,
    handler_pk: int,
    owner_info: tuple[int, str, int | None] | None,
    param_part: str,
    ret_part: str,
    keep_file: Callable[[str], bool] | None,
    middlewares: list[str],
    input_dtos: list[str],
    output_dtos: list[str],
) -> None:
    src_pks = [handler_pk] + ([owner_info[0]] if owner_info else [])
    marks = ",".join("?" * len(src_pks))
    use_rows = conn.execute(
        f"SELECT c.ma_nut_nguon, c.loai_con, nd.nhan AS target_label, t.duong_dan_tuong_doi AS target_file"
        f" FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh = 'USES_TYPE'"
        f" ORDER BY c.ma_canh",
        src_pks,
    ).fetchall()
    for src_pk, subtype, tlabel, tfile in use_rows:
        if keep_file is not None and tfile is not None and tfile != EXTERNAL_FILE and not keep_file(str(tfile)):
            continue
        name = str(tlabel).removesuffix("()")
        sub = (subtype or "").lower()
        if any(tok in sub for tok in _MIDDLEWARE_SUBTYPES) or _MIDDLEWARE_NAME_RE.search(name):
            _add_unique_type(middlewares, name)
            continue
        if int(src_pk) != handler_pk:
            continue
        if name in ret_part and name not in param_part:
            if not _is_excluded_dep_type(name):
                _add_unique_type(output_dtos, name)
        elif name in param_part:
            _add_input_dto(input_dtos, name)
        elif any(tok in name.lower() for tok in ("response", "result", "output", "out", "viewmodel")):
            if not _is_excluded_dep_type(name):
                _add_unique_type(output_dtos, name)
        else:
            _add_input_dto(input_dtos, name)

    for r in conn.execute(
        "SELECT nd.nhan, t.duong_dan_tuong_doi AS file FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'CALLS' ORDER BY c.ma_canh",
        (handler_pk,),
    ):
        if keep_file is not None and r["file"] is not None and not keep_file(str(r["file"])):
            continue
        cname = str(r["nhan"]).removesuffix("()")
        if _MIDDLEWARE_NAME_RE.search(cname) or _MIDDLEWARE_FN_RE.search(cname):
            _add_unique_type(middlewares, cname)


def _scan_kieu_bien_dtos(
    conn: sqlite3.Connection,
    handler_pk: int,
    param_part: str,
    input_dtos: list[str],
    output_dtos: list[str],
) -> None:
    has_sig_params = "(" in param_part and ")" in param_part
    for r in conn.execute("SELECT ten, kieu FROM kieu_bien WHERE ma_nut = ? ORDER BY ten", (handler_pk,)):
        vname, vtype = str(r["ten"]), str(r["kieu"]).split("<", 1)[0].split("[", 1)[0].strip()
        if not vtype[:1].isupper() or _is_excluded_dep_type(vtype):
            continue
        if vname in ("return", "__return__"):
            _add_unique_type(output_dtos, vtype)
            continue
        if has_sig_params and not re.search(rf"\b{re.escape(vname)}\b", param_part) and not _DTO_EXPLICIT_SUFFIX_RE.search(vtype):
            continue
        _add_input_dto(input_dtos, vtype)


def _scan_source_decorators(
    lines: list[str] | None,
    handler_line: int | None,
    owner_info: tuple[int, str, int | None] | None,
    middlewares: list[str],
    output_dtos: list[str],
) -> None:
    if not lines:
        return
    decs = _extract_decorators_window(lines, handler_line)
    if owner_info and owner_info[2]:
        decs = _extract_decorators_window(lines, owner_info[2]) + decs
    for dec in decs:
        m_mw = _NEST_MW_DEC_RE.search(dec)
        if m_mw:
            for ident in _IDENT_RE.findall(m_mw.group(1)):
                _add_unique_type(middlewares, ident)
        if _PY_MW_DEC_RE.search(dec):
            _add_unique_type(middlewares, dec.lstrip("@").split("(", 1)[0])
        m_rm = _PY_RESP_MODEL_RE.search(dec)
        if m_rm:
            _add_unique_type(output_dtos, m_rm.group(1))
    if handler_line and 1 <= handler_line <= len(lines):
        m_exp = _EXPRESS_ROUTE_ARGS_RE.search(lines[handler_line - 1])
        if m_exp:
            args = [a.strip() for a in m_exp.group(1).split(",") if a.strip()]
            for mw_arg in args[:-1]:
                ident_m = _IDENT_RE.match(mw_arg)
                if ident_m:
                    _add_unique_type(middlewares, ident_m.group(0))


def _collect_middlewares_and_dtos(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    handler_pk: int,
    handler_file: str | None,
    handler_line: int | None,
    handler_sig: str | None,
    owner_info: tuple[int, str, int | None] | None,
    keep_file: Callable[[str], bool] | None,
    *,
    handler_label: str | None = None,
) -> tuple[list[str], list[str], list[str]]:
    middlewares: list[str] = []
    input_dtos: list[str] = []
    output_dtos: list[str] = []
    is_route_registrar = bool(handler_label and _ROUTE_REG_FN_RE.match(handler_label.removesuffix("()")))

    lines = reader.lines(handler_file) if (keep_file is None or not handler_file or keep_file(handler_file)) else None
    sig_text = handler_sig or ""
    if lines and handler_line and 1 <= handler_line <= len(lines):
        snippet = " ".join(ln.strip() for ln in lines[handler_line - 1 : min(len(lines), handler_line + 3)])
        sig_text = snippet if not sig_text else f"{sig_text} {snippet}"

    paren_close = sig_text.find(")")
    param_part = sig_text[: paren_close + 1] if paren_close != -1 else sig_text
    ret_part = sig_text[paren_close + 1 :] if paren_close != -1 else ""

    _scan_uses_type_and_calls(
        conn, handler_pk, owner_info, param_part, ret_part, keep_file, middlewares, input_dtos, output_dtos
    )
    _scan_source_decorators(lines, handler_line, owner_info, middlewares, output_dtos)

    for m_dep in _FASTAPI_DEPENDS_RE.finditer(sig_text):
        _add_unique_type(middlewares, m_dep.group(1).rsplit(".", 1)[-1])
    if not is_route_registrar:
        for m_p in _TS_PARAM_TYPE_RE.finditer(param_part):
            _add_input_dto(input_dtos, m_p.group(1).split("<", 1)[0].strip())
    for pat in (_TS_RET_TYPE_RE, _PY_RET_TYPE_RE):
        m_r = pat.search(sig_text)
        if m_r and not _is_excluded_dep_type(m_r.group(1)):
            _add_unique_type(output_dtos, m_r.group(1))
    _scan_kieu_bien_dtos(conn, handler_pk, param_part, input_dtos, output_dtos)
    if is_route_registrar:
        input_dtos = [d for d in input_dtos if _DTO_EXPLICIT_SUFFIX_RE.search(d)]

    return middlewares, input_dtos, output_dtos


def _handler_reachable_tables(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    handler_pk: int,
    tables_by_pk: dict[int, DbTableRecord],
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    """Duyệt `CALLS` 0..3 bước từ `handler_pk` để gom các bảng DB chạm tới."""
    visited: set[int] = {handler_pk}
    queue: deque[tuple[int, int]] = deque([(handler_pk, 0)])
    while queue:
        cur_pk, depth = queue.popleft()
        if depth >= _MAX_HOPS_TABLES:
            continue
        rows = conn.execute(
            "SELECT nd.ma_nut, t.duong_dan_tuong_doi AS file"
            " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
            " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'CALLS'"
            "   AND nd.loai_nut IN ('function', 'method') AND nd.la_kiem_thu = 0",
            (cur_pk,),
        ).fetchall()
        for r in rows:
            nxt = int(r["ma_nut"])
            rel = r["file"]
            if keep_file is not None and rel is not None and rel != EXTERNAL_FILE and not keep_file(str(rel)):
                continue
            if nxt not in visited:
                visited.add(nxt)
                queue.append((nxt, depth + 1))

    if not visited or not tables_by_pk:
        return []
    marks = ",".join("?" * len(visited))
    ref_rows = conn.execute(
        f"SELECT c.ma_nut_dich AS tbl_pk, c.loai_con, c.dong_bang_chung AS line,"
        f"       c.diem_tin_cay AS score, ts.duong_dan_tuong_doi AS file"
        f" FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh = 'REFERENCES'"
        f"   AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')",
        sorted(visited),
    ).fetchall()

    table_ops: dict[str, set[str]] = {}
    table_meta: dict[str, DbTableRecord] = {}
    for r in ref_rows:
        tbl = tables_by_pk.get(int(r["tbl_pk"]))
        if tbl is None:
            continue
        rel = r["file"]
        if keep_file is not None and rel is not None and not keep_file(str(rel)):
            continue
        table_meta[tbl.full_name] = tbl
        ops_set = table_ops.setdefault(tbl.full_name, set())
        sub = str(r["loai_con"])
        if sub == "reads_table":
            ops_set.add("R")
        elif sub == "writes_table":
            line_text = reader.line(rel, r["line"]) or ""
            ops_set.update(classify_write_ops_for_table(line_text, tbl.name, edge_score=float(r["score"])) or ("W",))

    return [
        {
            "id": f"db:{full_name}",
            "name": table_meta[full_name].name,
            "full_name": full_name,
            "ops": sorted(table_ops[full_name], key=_OP_ORDER.index),
        }
        for full_name in sorted(table_meta)
    ]


def _load_route_relations(
    conn: sqlite3.Connection,
    route_pks: list[int],
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, list[sqlite3.Row]], dict[int, list[sqlite3.Row]], set[int]]:
    handles_by_route: dict[int, list[sqlite3.Row]] = {}
    calls_by_route: dict[int, list[sqlite3.Row]] = {}
    raw_server_pks: set[int] = set()
    if not route_pks:
        return handles_by_route, calls_by_route, raw_server_pks

    marks = ",".join("?" * len(route_pks))
    for hr in conn.execute(
        f"SELECT c.ma_nut_dich AS route_pk, c.loai_con, c.muc_tin_cay, c.dong_bang_chung AS ev_line,"
        f"       ns.ma_nut AS handler_pk, ns.id_nut AS handler_id, ns.nhan AS handler_label,"
        f"       ns.dong_bat_dau AS handler_line, ns.chu_ky AS handler_sig, ts.duong_dan_tuong_doi AS handler_file"
        f" FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" WHERE c.loai_canh = 'HANDLES' AND c.ma_nut_dich IN ({marks})"
        f" ORDER BY ts.duong_dan_tuong_doi, ns.dong_bat_dau, ns.id_nut",
        route_pks,
    ):
        raw_server_pks.add(int(hr["route_pk"]))
        hfile = hr["handler_file"]
        if hfile == EXTERNAL_FILE or (keep_file is not None and hfile is not None and not keep_file(str(hfile))):
            continue
        handles_by_route.setdefault(int(hr["route_pk"]), []).append(hr)

    for cr in conn.execute(
        f"SELECT c.ma_nut_dich AS route_pk, c.loai_con, c.muc_tin_cay, c.dong_bang_chung AS ev_line,"
        f"       ns.ma_nut AS client_pk, ns.id_nut AS client_id, ns.nhan AS client_label, ns.dong_bat_dau AS client_line,"
        f"       ts.duong_dan_tuong_doi AS client_file"
        f" FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" WHERE c.loai_canh = 'HTTP_CALLS' AND c.ma_nut_dich IN ({marks})"
        f" ORDER BY ts.duong_dan_tuong_doi, c.dong_bang_chung, ns.id_nut",
        route_pks,
    ):
        cfile = cr["client_file"]
        if cfile == EXTERNAL_FILE or (keep_file is not None and cfile is not None and not keep_file(str(cfile))):
            continue
        calls_by_route.setdefault(int(cr["route_pk"]), []).append(cr)

    return handles_by_route, calls_by_route, raw_server_pks


def _matches_route_filters(
    item: dict[str, Any],
    m_filter: str | None,
    mod_filter: str | None,
    q_filter: str | None,
) -> bool:
    if m_filter and item["method"] != m_filter:
        return False
    if mod_filter and item["controller_or_module"].lower() != mod_filter:
        return False
    if q_filter:
        haystack = " ".join([
            item["method"],
            item["path"],
            item["controller_or_module"],
            item["handler"]["label"] if item["handler"] else "",
            item["file"] or "",
            " ".join(item["middlewares"]),
            " ".join(item["input_dto"]),
            " ".join(item["output_dto"]),
            " ".join(t["name"] for t in item["tables_touched"]),
        ]).lower()
        if q_filter not in haystack:
            return False
    return True


_DTO_BLOCK_RE_TMPL = r"(?:class|interface|type)\s+{name}\s*(?:=\s*)?\{{([\s\S]{{0,3000}}?)\}}"
_TS_FIELD_LINE_RE = re.compile(
    r"""(?:^|[;,\n])\s*(?:readonly\s+|public\s+|private\s+|protected\s+)?([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*((?:=>|[^;\n={}])+)""",
    re.MULTILINE,
)
_PY_FIELD_LINE_RE = re.compile(
    r"""^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^\s=#\n]+(?:\[[^\]]+\])?)""",
    re.MULTILINE,
)
_HTTP_CODE_DEC_RE = re.compile(r"@HttpCode\s*\(\s*(\d{3})\s*\)|status_code\s*=\s*(\d{3})|\.status\s*\(\s*(\d{3})\s*\)")
_CLIENT_CALL_GENERIC_RE = re.compile(
    r"""\b(?:fetch|axios\.(?:get|post|put|patch|delete|request)|httpClient\.(?:get|post|put|patch|delete))\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>"""
)
_CLIENT_TYPED_RES_RE = re.compile(
    r"""(?:const|let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*([A-Z][A-Za-z0-9_]*)\s*=|as\s+([A-Z][A-Za-z0-9_]*)"""
)
_UNINFERABLE_TYPES = frozenset({"any", "unknown", "object", "dict", "mixed", "dynamic"})


def _normalize_dto_type(raw_type: str | None) -> tuple[str | None, bool]:
    if not raw_type:
        return None, False
    cleaned = raw_type.strip().rstrip(";,")
    nullable = False
    if "|" in cleaned:
        parts = [p.strip() for p in cleaned.split("|")]
        non_null = [p for p in parts if p not in ("null", "undefined", "None")]
        if len(non_null) < len(parts):
            nullable = True
        cleaned = " | ".join(non_null) if non_null else "null"
    low = cleaned.lower()
    if low in _UNINFERABLE_TYPES:
        return None, nullable
    alias_map = {
        "int": "number",
        "float": "number",
        "double": "number",
        "decimal": "number",
        "str": "string",
        "bool": "boolean",
    }
    return alias_map.get(low, cleaned), nullable


def _extract_dto_fields(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    dto_names: list[str],
    keep_file: Callable[[str], bool] | None,
    *,
    preferred_file: str | None = None,
) -> list[dict[str, Any]]:
    """Trích danh sách trường + kiểu của các DTO/interface được phép qua `keep_file`."""
    fields: list[dict[str, Any]] = []
    seen_fields: set[str] = set()
    for dname in dto_names:
        rows = conn.execute(
            "SELECT n.dong_bat_dau, n.dong_ket_thuc, t.duong_dan_tuong_doi AS file"
            " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.nhan = ? AND n.loai_nut IN ('class', 'type', 'interface')"
            " ORDER BY CASE WHEN t.duong_dan_tuong_doi = ? THEN 0 ELSE 1 END, t.duong_dan_tuong_doi",
            (dname, preferred_file or ""),
        ).fetchall()
        cand_files: list[tuple[str, int | None, int | None]] = []
        for r in rows:
            rel = str(r["file"])
            if rel != EXTERNAL_FILE and (keep_file is None or keep_file(rel)):
                cand_files.append((rel, r["dong_bat_dau"], r["dong_ket_thuc"]))
        if not cand_files and preferred_file and (keep_file is None or keep_file(preferred_file)):
            cand_files.append((preferred_file, None, None))

        for rel, line_hint, end_hint in cand_files:
            lines = reader.lines(rel)
            if not lines:
                continue
            full_text = "\n".join(lines)
            m_blk = re.search(_DTO_BLOCK_RE_TMPL.format(name=re.escape(dname)), full_text)
            if m_blk:
                blk_body = m_blk.group(1)
                blk_line = full_text.count("\n", 0, m_blk.start()) + 1
                for fm in _TS_FIELD_LINE_RE.finditer(blk_body):
                    fname = fm.group(1)
                    raw_ftype = fm.group(3).strip()
                    # Bỏ qua thuộc tính callback dạng hàm mũi tên (`onClose: () => void`) — không phải trường JSON wire.
                    if "=>" in raw_ftype:
                        continue
                    if fname in seen_fields:
                        continue
                    seen_fields.add(fname)
                    ntype, nullable = _normalize_dto_type(raw_ftype)
                    fline = blk_line + blk_body.count("\n", 0, fm.start())
                    fields.append({
                        "name": escape_display_identifier(fname),
                        "type": escape_display_identifier(ntype) if ntype else None,
                        "nullable": nullable or bool(fm.group(2)),
                        "file": rel,
                        "line": fline,
                    })
                break
            if rel.endswith(".py") and line_hint:
                py_end = end_hint if (end_hint is not None and end_hint >= line_hint) else (line_hint + 30)
                snippet = "\n".join(lines[max(0, line_hint - 1) : min(len(lines), py_end)])
                for fm in _PY_FIELD_LINE_RE.finditer(snippet):
                    fname = fm.group(1)
                    if fname in seen_fields or fname in ("def", "class", "return"):
                        continue
                    seen_fields.add(fname)
                    ntype, nullable = _normalize_dto_type(fm.group(2))
                    fline = line_hint + snippet.count("\n", 0, fm.start())
                    fields.append({
                        "name": escape_display_identifier(fname),
                        "type": escape_display_identifier(ntype) if ntype else None,
                        "nullable": nullable,
                        "file": rel,
                        "line": fline,
                    })
                break
    return fields


def _infer_inline_literal_fields(
    lines: list[str] | None,
    rel: str | None,
    start_line: int | None,
    end_line: int | None = None,
) -> list[dict[str, Any]]:
    """Suy ra trường từ object literal trả về hoặc gửi đi (`{ total: 42 }`, `{ total: '42' }`)."""
    if not lines or not rel or not start_line:
        return []
    ls = max(1, start_line)
    le = min(len(lines), end_line or (ls + 20))
    snippet = "\n".join(lines[ls - 1 : le])
    m_ret = re.search(r"return\s*\{([^}]{1,400})\}", snippet)
    if not m_ret:
        return []
    out: list[dict[str, Any]] = []
    for part in m_ret.group(1).split(","):
        if ":" not in part:
            continue
        k, v = part.split(":", 1)
        fname = k.strip()
        val = v.strip()
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", fname):
            continue
        inferred_t: str | None = None
        if re.fullmatch(r"-?\d+(?:\.\d+)?", val):
            inferred_t = "number"
        elif (val.startswith(("'", '"', "`")) and val.endswith(("'", '"', "`"))) or val.startswith("String("):
            inferred_t = "string"
        elif val in ("true", "false"):
            inferred_t = "boolean"
        out.append({
            "name": escape_display_identifier(fname),
            "type": inferred_t,
            "nullable": False,
            "file": rel,
            "line": ls + snippet[: m_ret.start()].count("\n"),
        })
    return out


def _collect_route_consumers(
    conn: sqlite3.Connection,
    clients_rows: list[sqlite3.Row],
    r_method: str,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Tách rõ consumer gọi trực tiếp (`HTTP_CALLS`) vs consumer gián tiếp 1-hop (`CALLS -> client`)."""
    direct: list[dict[str, Any]] = []
    indirect: list[dict[str, Any]] = []
    seen_direct: set[str] = set()
    seen_indirect: set[tuple[str, str]] = set()

    for cr in clients_rows:
        cid = str(cr["client_id"])
        if cid in seen_direct:
            continue
        seen_direct.add(cid)
        clabel = escape_display_identifier(str(cr["client_label"]))
        cfile = cr["client_file"]
        cline = cr["ev_line"] or cr["client_line"]
        client_pk = int(cr["client_pk"])
        direct.append({
            "consumer_id": cid,
            "label": clabel,
            "file": cfile,
            "line": cline,
            "hop_kind": "direct",
            "via_symbol": None,
            "method": r_method,
            "confidence": str(cr["muc_tin_cay"]),
        })
        caller_rows = conn.execute(
            "SELECT ns.id_nut, ns.nhan, ns.dong_bat_dau, c.dong_bang_chung,"
            "       ts.duong_dan_tuong_doi AS file"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " WHERE c.ma_nut_dich = ? AND c.loai_canh = 'CALLS' AND ns.la_kiem_thu = 0"
            " ORDER BY ts.duong_dan_tuong_doi, ns.dong_bat_dau, ns.id_nut",
            (client_pk,),
        ).fetchall()
        for up in caller_rows:
            ufile = up["file"]
            if ufile == EXTERNAL_FILE or (keep_file is not None and ufile is not None and not keep_file(str(ufile))):
                continue
            uid = str(up["id_nut"])
            if uid == cid or (uid, cid) in seen_indirect:
                continue
            seen_indirect.add((uid, cid))
            indirect.append({
                "consumer_id": uid,
                "label": escape_display_identifier(str(up["nhan"])),
                "file": ufile,
                "line": up["dong_bang_chung"] or up["dong_bat_dau"],
                "hop_kind": "one_hop",
                "via_symbol": clabel,
                "method": r_method,
                "confidence": "INFERRED",
            })
    return direct, indirect


def _collect_client_expected_dtos(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    consumers: list[dict[str, Any]],
    keep_file: Callable[[str], bool] | None,
) -> list[tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], bool]]:
    """Thu DTO request/response kỳ vọng từ phạm vi hàm client caller; tách rạch ròi `type_uninferable`."""
    cids = [str(c["consumer_id"]) for c in consumers if c.get("consumer_id")]
    spans: dict[str, tuple[int, int]] = {}
    if cids:
        marks = ",".join("?" * len(cids))
        for r in conn.execute(
            f"SELECT id_nut, dong_bat_dau, dong_ket_thuc FROM nut WHERE id_nut IN ({marks})",
            cids,
        ):
            if r["dong_bat_dau"] is not None and r["dong_ket_thuc"] is not None:
                spans[str(r["id_nut"])] = (int(r["dong_bat_dau"]), int(r["dong_ket_thuc"]))

    out: list[tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], bool]] = []
    for cons in consumers:
        cfile = cons.get("file")
        cline = cons.get("line") or 1
        if not cfile or (keep_file is not None and not keep_file(cfile)):
            continue
        lines = reader.lines(cfile)
        if not lines:
            continue
        cid = str(cons.get("consumer_id") or "")
        if cid in spans:
            ls, le = spans[cid]
            win = "\n".join(lines[max(0, ls - 1) : min(len(lines), le)])
        else:
            win = "\n".join(lines[max(0, cline - 2) : min(len(lines), cline + 8)])
        res_names: list[str] = []
        for pat in (_CLIENT_CALL_GENERIC_RE, _CLIENT_TYPED_RES_RE):
            for m in pat.finditer(win):
                cand = next((g for g in m.groups() if g), None)
                if cand and cand not in res_names and cand not in _IGNORED_TYPES:
                    res_names.append(cand)
        req_names: list[str] = []
        cons_method = str(cons.get("method") or "").upper()
        if cons_method not in _BODY_LESS_METHODS:
            for m_p in _TS_PARAM_TYPE_RE.finditer(win):
                tname = m_p.group(1).split("<", 1)[0].strip()
                if tname not in _IGNORED_TYPES and tname not in req_names and not _is_excluded_dep_type(tname):
                    req_names.append(tname)

        exp_out = _extract_dto_fields(conn, reader, res_names, keep_file, preferred_file=cfile) if res_names else []
        exp_in = _extract_dto_fields(conn, reader, req_names, keep_file, preferred_file=cfile) if req_names else []
        untyped_res = bool(
            re.search(r":\s*(?:any|unknown)\b|\.\s*json\s*\(\s*\)", win) and not exp_out
        )
        out.append((cons, exp_in, exp_out, untyped_res))
    return out


def _compare_field_lists(
    location: str,
    expected_fields: list[dict[str, Any]],
    actual_fields: list[dict[str, Any]],
    *,
    client_file: str | None,
    client_line: int | None,
    handler_file: str | None,
    handler_line: int | None,
    untyped_client: bool = False,
) -> list[dict[str, Any]]:
    drifts: list[dict[str, Any]] = []
    exp_by_name = {f["name"]: f for f in expected_fields}
    act_by_name = {f["name"]: f for f in actual_fields}

    if untyped_client and actual_fields and not expected_fields:
        for act_item in actual_fields:
            drifts.append({
                "field": act_item["name"],
                "location": location,
                "expected_type": None,
                "actual_type": act_item["type"],
                "drift_kind": "type_uninferable",
                "handler_file": act_item.get("file") or handler_file,
                "handler_line": act_item.get("line") or handler_line,
                "client_file": client_file,
                "client_line": client_line,
            })
        return drifts

    for fname in sorted(set(exp_by_name) | set(act_by_name)):
        ef = exp_by_name.get(fname)
        af = act_by_name.get(fname)
        if ef is not None and af is not None:
            et, at = ef["type"], af["type"]
            if et is None or at is None:
                if et != at:
                    drifts.append({
                        "field": fname,
                        "location": location,
                        "expected_type": et,
                        "actual_type": at,
                        "drift_kind": "type_uninferable",
                        "handler_file": af.get("file") or handler_file,
                        "handler_line": af.get("line") or handler_line,
                        "client_file": ef.get("file") or client_file,
                        "client_line": ef.get("line") or client_line,
                    })
            elif et != at:
                drifts.append({
                    "field": fname,
                    "location": location,
                    "expected_type": et,
                    "actual_type": at,
                    "drift_kind": "type_changed",
                    "handler_file": af.get("file") or handler_file,
                    "handler_line": af.get("line") or handler_line,
                    "client_file": ef.get("file") or client_file,
                    "client_line": ef.get("line") or client_line,
                })
            elif bool(ef.get("nullable")) != bool(af.get("nullable")):
                drifts.append({
                    "field": fname,
                    "location": location,
                    "expected_type": et,
                    "actual_type": at,
                    "drift_kind": "nullable_changed",
                    "handler_file": af.get("file") or handler_file,
                    "handler_line": af.get("line") or handler_line,
                    "client_file": ef.get("file") or client_file,
                    "client_line": ef.get("line") or client_line,
                })
        elif ef is not None and actual_fields:
            drifts.append({
                "field": fname,
                "location": location,
                "expected_type": ef["type"],
                "actual_type": None,
                "drift_kind": "removed",
                "handler_file": handler_file,
                "handler_line": handler_line,
                "client_file": ef.get("file") or client_file,
                "client_line": ef.get("line") or client_line,
            })
        elif af is not None and expected_fields:
            drifts.append({
                "field": fname,
                "location": location,
                "expected_type": None,
                "actual_type": af["type"],
                "drift_kind": "added",
                "handler_file": af.get("file") or handler_file,
                "handler_line": af.get("line") or handler_line,
                "client_file": client_file,
                "client_line": client_line,
            })
    return drifts


def _build_route_contract(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    *,
    route_id: str,
    r_method: str,
    r_path: str,
    framework: str,
    fw_raw: str,
    ctrl_or_mod: str,
    middlewares: list[str],
    input_dto: list[str],
    output_dto: list[str],
    handler_obj: dict[str, Any] | None,
    clients_rows: list[sqlite3.Row],
    keep_file: Callable[[str], bool] | None,
) -> dict[str, Any]:
    hfile = handler_obj.get("file") if handler_obj else None
    hline = handler_obj.get("line") if handler_obj else None
    h_lines = reader.lines(hfile) if (hfile and (keep_file is None or keep_file(hfile))) else None

    in_fields = _extract_dto_fields(conn, reader, input_dto, keep_file, preferred_file=hfile)
    out_fields = _extract_dto_fields(conn, reader, output_dto, keep_file, preferred_file=hfile)
    if not out_fields:
        out_fields = _infer_inline_literal_fields(h_lines, hfile, hline)

    status_codes: list[int] = []
    if h_lines and hline:
        win = "\n".join(h_lines[max(0, hline - 5) : min(len(h_lines), hline + 20)])
        for cm in _HTTP_CODE_DEC_RE.finditer(win):
            code = int(next(g for g in cm.groups() if g))
            if code not in status_codes:
                status_codes.append(code)
    if not status_codes:
        status_codes = [201 if r_method == "POST" else 200]

    direct_consumers, indirect_consumers = _collect_route_consumers(conn, clients_rows, r_method, keep_file)
    all_consumers = [*direct_consumers, *indirect_consumers]
    drifts: list[dict[str, Any]] = []
    seen_drift: set[tuple[str, str, str, str | None]] = set()
    for cons, exp_in, exp_out, untyped_res in _collect_client_expected_dtos(conn, reader, all_consumers, keep_file):
        req_drifts = (
            []
            if r_method in _BODY_LESS_METHODS
            else _compare_field_lists(
                "request",
                exp_in,
                in_fields,
                client_file=cons.get("file"),
                client_line=cons.get("line"),
                handler_file=hfile,
                handler_line=hline,
            )
        )
        res_drifts = _compare_field_lists(
            "response",
            exp_out,
            out_fields,
            client_file=cons.get("file"),
            client_line=cons.get("line"),
            handler_file=hfile,
            handler_line=hline,
            untyped_client=untyped_res,
        )
        for d in req_drifts + res_drifts:
            dk = (d["location"], d["field"], d["drift_kind"], d["client_file"])
            if dk not in seen_drift:
                seen_drift.add(dk)
                drifts.append(d)

    # Cũng phát hiện trường kiểu không suy ra được ngay trên handler DTO
    for loc, flist in (("request", in_fields), ("response", out_fields)):
        for f in flist:
            if f["type"] is None:
                dk = (loc, f["name"], "type_uninferable", None)
                if dk not in seen_drift:
                    seen_drift.add(dk)
                    drifts.append({
                        "field": f["name"],
                        "location": loc,
                        "expected_type": None,
                        "actual_type": None,
                        "drift_kind": "type_uninferable",
                        "handler_file": f.get("file") or hfile,
                        "handler_line": f.get("line") or hline,
                        "client_file": None,
                        "client_line": None,
                    })

    mw_supported = (not fw_raw) or (fw_raw in _FRAMEWORK_LABELS)
    return {
        "route_id": route_id,
        "method": r_method,
        "pattern": r_path,
        "framework": framework,
        "service_id": escape_display_identifier(ctrl_or_mod),
        "middlewares": [
            {"name": escape_display_identifier(m), "file": hfile, "line": hline}
            for m in middlewares
        ],
        "middleware_parser_supported": mw_supported,
        "input_dto_fields": [{"name": f["name"], "type": f["type"]} for f in in_fields],
        "output_dto_fields": [{"name": f["name"], "type": f["type"]} for f in out_fields],
        "status_codes": status_codes,
        "drifts": drifts,
        "direct_consumers": direct_consumers,
        "indirect_consumers": indirect_consumers,
        "confidence": "EXTRACTED" if (handler_obj and (in_fields or out_fields)) else "INFERRED",
    }


_CLIENT_LANG_MAP: dict[str, str] = {
    "typescript": "typescript",
    "tsx": "typescript",
    "javascript": "javascript",
    "jsx": "javascript",
    "python": "python",
    "dart": "dart",
    "go": "go",
    "swift": "swift",
    "rust": "rust",
    "java": "java",
    "kotlin": "kotlin",
}
_CLIENT_HTTP_QUICK_TOKENS = (
    "fetch(", "axios", "requests.", "httpx", "dio.", "http.", "ky.",
    "httpClient", "apiClient", "axiosInstance", "Uri.parse", "URLSession",
    "RestTemplate", "WebClient", "reqwest", "http.Get", "http.Post", "http.NewRequest",
)
_TEST_FILE_HINT_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|specs?|fixtures?)/|\.(?:test|spec)\.[^/]+$|(?:^|/)test_[^/]+\.py$|_test\.go$",
    re.IGNORECASE,
)


def _enclosing_client_node(conn: sqlite3.Connection, rel_path: str, line: int) -> tuple[str, str]:
    row = conn.execute(
        "SELECT n.id_nut, n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut IN ('function', 'method')"
        " AND n.dong_bat_dau IS NOT NULL AND n.dong_ket_thuc IS NOT NULL"
        " AND n.dong_bat_dau <= ? AND n.dong_ket_thuc >= ?"
        " ORDER BY (n.dong_ket_thuc - n.dong_bat_dau) ASC LIMIT 1",
        (rel_path, line, line),
    ).fetchone()
    if row is not None:
        return str(row["id_nut"]), str(row["nhan"])
    frow = conn.execute(
        "SELECT n.id_nut, n.nhan FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut = 'file' LIMIT 1",
        (rel_path,),
    ).fetchone()
    if frow is not None:
        return str(frow["id_nut"]), str(frow["nhan"])
    return f"{rel_path}#file", posixpath.basename(rel_path)


def _supplement_unmatched_client_calls(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    server_items: list[dict[str, Any]],
    unmatched_calls: list[dict[str, Any]],
    keep_file: Callable[[str], bool] | None,
) -> None:
    """Bổ sung lời gọi HTTP client nội bộ chưa khớp server route (khi `http_linker` không tạo nút `#route` ảo)."""
    if not server_items:
        return
    matched_sites = {
        (str(c["file"]), int(c["line"]))
        for it in server_items
        for c in it["clients"]
        if c.get("file") and c.get("line") is not None
    }
    server_keys = {str(it["route_key"]) for it in server_items}
    existing = {
        (str(u["file"]), int(u["line"]), str(u["route_key"]))
        for u in unmatched_calls
        if u.get("file") and u.get("line") is not None
    }
    file_rows = conn.execute(
        "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep"
        " WHERE duong_dan_tuong_doi <> ? ORDER BY duong_dan_tuong_doi LIMIT 500",
        (EXTERNAL_FILE,),
    ).fetchall()
    for row in file_rows:
        rel = str(row["duong_dan_tuong_doi"])
        lang = _CLIENT_LANG_MAP.get(str(row["ngon_ngu"] or "").lower())
        if not lang or _TEST_FILE_HINT_RE.search(rel):
            continue
        if keep_file is not None and not keep_file(rel):
            continue
        buf = reader.lines(rel)
        text = "\n".join(buf) if buf else ""
        if not text or not any(tok in text for tok in _CLIENT_HTTP_QUICK_TOKENS):
            continue
        for call in extract_client_http_calls(rel, text, lang):
            if call.is_external or call.route_key in server_keys:
                continue
            if (call.file, call.line) in matched_sites:
                continue
            dedup = (call.file, call.line, call.route_key)
            if dedup in existing:
                continue
            existing.add(dedup)
            cid, clabel = _enclosing_client_node(conn, call.file, call.line)
            unmatched_calls.append({
                "id": cid,
                "label": clabel,
                "method": call.method,
                "path": call.canon_path,
                "route_key": call.route_key,
                "library": call.library,
                "file": call.file,
                "line": call.line,
                "confidence": "INFERRED",
            })


def list_routes(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    method: str | None = None,
    module: str | None = None,
    q: str | None = None,
    limit: int = 500,
    drift: bool = False,
    view: str | None = None,
    run_id: str | None = None,
    observed_shapes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Liệt kê toàn bộ server HTTP routes + unmatched client calls kèm DTO, middleware, DB tables và thống kê."""
    conn = store.conn
    effective_drift = bool(drift) or view == "observed_diff"
    reader = _FileLineReader(root)
    revision = _git_head(root)
    _, tables_by_pk = _allowed_tables_map(store, keep_file)

    route_rows = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.chu_ky, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = ?"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.nhan",
        (NodeKind.ROUTE.value,),
    ).fetchall()

    allowed_routes = [
        r for r in route_rows
        if r["file"] != EXTERNAL_FILE
        and not _is_non_api_html_route(str(r["nhan"]), str(r["ten_day_du"]), r["file"])
        and (keep_file is None or r["file"] is None or keep_file(str(r["file"])))
    ]
    route_pks = [int(r["ma_nut"]) for r in allowed_routes]
    handles_by_route, calls_by_route, raw_server_pks = _load_route_relations(conn, route_pks, keep_file)

    handler_pks = [int(hr["handler_pk"]) for hrs in handles_by_route.values() for hr in hrs]
    owners_by_handler = _owner_pks_by_pk(conn, handler_pks)

    server_items: list[dict[str, Any]] = []
    seen_route_keys: set[tuple[str, str | None, str | None, int | None]] = set()
    unmatched_calls: list[dict[str, Any]] = []
    nest_global_guards: list[str] | None = None

    for r in allowed_routes:
        rpk = int(r["ma_nut"])
        r_method, r_path, r_key = _parse_route_identity(str(r["nhan"]), str(r["ten_day_du"]))
        handlers = handles_by_route.get(rpk, [])
        clients_rows = calls_by_route.get(rpk, [])

        if rpk not in raw_server_pks and clients_rows:
            for cr in clients_rows:
                sub = str(cr["loai_con"] or "")
                lib = sub.removeprefix("http.") if sub.startswith("http.") else sub
                unmatched_calls.append({
                    "id": str(cr["client_id"]),
                    "label": str(cr["client_label"]),
                    "method": r_method,
                    "path": r_path,
                    "route_key": r_key,
                    "library": lib,
                    "file": cr["client_file"],
                    "line": cr["ev_line"] or cr["client_line"],
                    "confidence": str(cr["muc_tin_cay"]),
                })
            continue

        if rpk in raw_server_pks and not handlers:
            continue

        declared = parse_route_middleware_signature(r["chu_ky"])
        clients = [
            {
                "id": str(cr["client_id"]),
                "label": str(cr["client_label"]),
                "file": cr["client_file"],
                "line": cr["ev_line"] or cr["client_line"],
                "confidence": str(cr["muc_tin_cay"]),
            }
            for cr in clients_rows
        ]
        handler_targets: list[sqlite3.Row | None] = list(handlers) if handlers else [None]

        for primary in handler_targets:
            handler_obj = (
                {
                    "id": str(primary["handler_id"]),
                    "label": str(primary["handler_label"]),
                    "file": primary["handler_file"],
                    "line": primary["handler_line"],
                }
                if primary is not None
                else None
            )
            handler_id = str(primary["handler_id"]) if primary is not None else None
            item_file = (
                (primary["handler_file"] or r["file"])
                if (primary is not None and len(handler_targets) > 1)
                else r["file"]
            )
            item_line = (
                (primary["handler_line"] if primary["handler_line"] is not None else r["dong_bat_dau"])
                if (primary is not None and len(handler_targets) > 1)
                else r["dong_bat_dau"]
            )
            dedup_key = (str(r["id_nut"]), handler_id, item_file, item_line)
            if dedup_key in seen_route_keys:
                continue
            seen_route_keys.add(dedup_key)

            owner_info = owners_by_handler.get(int(primary["handler_pk"])) if primary is not None else None
            ctrl_or_mod = _derive_module_name(owner_info[1] if owner_info else None, item_file)

            fw_raw = str(primary["loai_con"] or "").removeprefix("http.") if primary is not None else ""
            framework = _FRAMEWORK_LABELS.get(fw_raw, fw_raw or "http")

            if primary is not None:
                middlewares, input_dto, output_dto = _collect_middlewares_and_dtos(
                    conn,
                    reader,
                    int(primary["handler_pk"]),
                    primary["handler_file"],
                    primary["handler_line"],
                    primary["handler_sig"],
                    owner_info,
                    keep_file,
                    handler_label=str(primary["handler_label"]),
                )
                tables_touched = _handler_reachable_tables(
                    conn, reader, int(primary["handler_pk"]), tables_by_pk, keep_file
                )
                confidence = str(primary["muc_tin_cay"])
            else:
                middlewares, input_dto, output_dto, tables_touched = [], [], [], []
                confidence = "INFERRED"

            # Middleware gắn lúc khai báo route (Gin `Use`, Vapor `middlewares:`, ...) đứng trước middleware suy từ handler.
            if declared:
                middlewares = declared + [m for m in middlewares if m not in declared]

            if fw_raw == "nestjs":
                if nest_global_guards is None:
                    nest_global_guards = _nest_global_guards(conn, reader, keep_file)
                for guard in nest_global_guards:
                    _add_unique_type(middlewares, f"{guard} (global)")

            route_entry: dict[str, Any] = {
                "id": str(r["id_nut"]),
                "handler_id": handler_id,
                "method": r_method,
                "path": r_path,
                "route_key": r_key,
                "framework": framework,
                "handler": handler_obj,
                "controller_or_module": ctrl_or_mod,
                "middlewares": middlewares,
                "input_dto": input_dto,
                "output_dto": output_dto,
                "tables_touched": tables_touched,
                "clients": clients,
                "confidence": confidence,
                "file": item_file,
                "line": item_line,
                "revision": revision,
            }
            if effective_drift:
                contract = _build_route_contract(
                    conn,
                    reader,
                    route_id=str(r["id_nut"]),
                    r_method=r_method,
                    r_path=r_path,
                    framework=framework,
                    fw_raw=fw_raw,
                    ctrl_or_mod=ctrl_or_mod,
                    middlewares=middlewares,
                    input_dto=input_dto,
                    output_dto=output_dto,
                    handler_obj=handler_obj,
                    clients_rows=clients_rows,
                    keep_file=keep_file,
                )
                route_entry["contract"] = contract
                route_entry["drifts"] = contract["drifts"]
                route_entry["direct_consumers"] = contract["direct_consumers"]
                route_entry["indirect_consumers"] = contract["indirect_consumers"]
            server_items.append(route_entry)

    _supplement_unmatched_client_calls(conn, reader, server_items, unmatched_calls, keep_file)

    m_filter = method.strip().upper() if method and method.strip() else None
    mod_filter = module.strip().lower() if module and module.strip() else None
    q_filter = q.strip().lower() if q and q.strip() else None

    filtered_routes = [it for it in server_items if _matches_route_filters(it, m_filter, mod_filter, q_filter)]
    filtered_unmatched = [
        it for it in unmatched_calls
        if (not m_filter or it["method"] == m_filter)
        and (not q_filter or q_filter in f"{it['method']} {it['path']} {it['label']} {it['file'] or ''}".lower())
    ]

    methods_counter: Counter[str] = Counter(it["method"] for it in filtered_routes)
    modules_counter: Counter[str] = Counter(it["controller_or_module"] for it in filtered_routes)
    matched_count = sum(1 for it in filtered_routes if it["clients"])
    safe_limit = max(1, min(int(limit), 2000))

    result: dict[str, Any] = {
        "routes": filtered_routes[:safe_limit],
        "unmatched_client_calls": filtered_unmatched,
        "truncated": len(filtered_routes) > safe_limit,
        "revision": revision,
        "stats": {
            "total_routes": len(filtered_routes),
            "matched_routes": matched_count,
            "orphan_routes": len(filtered_routes) - matched_count,
            "unmatched_calls": len(filtered_unmatched),
            "methods_breakdown": dict(sorted(methods_counter.items())),
            "modules_breakdown": dict(sorted(modules_counter.items())),
        },
        "supported_frameworks": list(SUPPORTED_FRAMEWORKS),
    }
    if drift:
        drift_items = [
            {
                "route_id": it["id"],
                "method": it["method"],
                "path": it["path"],
                "drifts": it.get("drifts") or [],
            }
            for it in filtered_routes
            if it.get("drifts")
        ]
        all_drifts = [d for item in drift_items for d in item["drifts"]]
        result["drift"] = {
            "routes_with_drift": len(drift_items),
            "total_drifts": len(all_drifts),
            "uninferable_types": sum(1 for d in all_drifts if d["drift_kind"] == "type_uninferable"),
            "items": drift_items,
        }
    if view == "observed_diff":
        from nexgraph_engine.analysis.routes.observed_diff import build_observed_diff_from_catalog

        result["observed_diff"] = build_observed_diff_from_catalog(
            store,
            root,
            catalog=result,
            run_id=run_id,
            keep_file=keep_file,
            observed_shapes=observed_shapes,
        )
    return result


# ── Route Sequence (Client -> Route -> Handler -> Controller -> Service -> Repo -> DB) ──────────────────────────

@dataclass
class _SeqNode:
    pk: int
    node_id: str
    label: str
    kind: str
    file: str | None
    line: int | None
    owner: str | None
    parent_pk: int | None
    call_line: int | None
    order: int
    role: str
    children: list[int] = field(default_factory=list)


def _clean_method_label(label: str, owner: str | None, kind: str) -> str:
    name = label[:-2] if label.endswith("()") else label
    if owner and name.startswith(owner + "."):
        name = name[len(owner) + 1 :]
    name = name.lstrip(".") or label
    return f"{name}()" if kind in ("function", "method") else name


def _infer_code_role(file_path: str | None, owner: str | None, *, is_handler: bool = False) -> str:
    if is_handler:
        return "handler"
    combined = f"{file_path or ''} {owner or ''}".lower()
    if any(tok in combined for tok in ("repo", "repository", "dal", "dao", "prisma", "dbcontext")):
        return "repo"
    if any(tok in combined for tok in ("service", "usecase", "interactor")):
        return "service"
    if any(tok in combined for tok in ("controller", "router", "route", "handler")):
        return "handler"
    return "code"


def _esc_mermaid(text: str | None) -> str:
    flat = re.sub(r"\s+", " ", text or "").strip()
    return re.sub(r'[#;<>"%]', lambda m: f"#{ord(m.group())};", flat)


def _render_route_mermaid(detail: dict[str, Any]) -> str:
    op_words = {"C": "tạo", "R": "đọc", "U": "sửa", "D": "xoá", "W": "ghi"}
    alias: dict[str, str] = {}
    lines = ["sequenceDiagram", f"    %% {_esc_mermaid(detail['flow']['name'])}"]
    for idx, life in enumerate(detail["lifelines"]):
        alias[life["id"]] = f"P{idx}"
        name = ("CSDL" if not life["label"] else f"CSDL: {life['label']}") if life["kind"] == "db" else life["label"]
        lines.append(f"    participant P{idx} as {_esc_mermaid(name)}")
    merged = any(life["id"] == "D" for life in detail["lifelines"])
    for msg in detail["messages"]:
        if msg["kind"] == "call":
            lbl = msg["label"]
            if msg["collapsed"]:
                lbl += f" (+{msg['collapsed']} bước ẩn)"
        elif msg["kind"] == "migrate":
            lbl = "di trú"
        else:
            ops = msg["ops"]
            lbl = f"{' + '.join(op_words.get(o, o) for o in ops)} ({' '.join(ops)})" if ops else "ghi"
            if msg.get("weak"):
                lbl += " ~"
            if merged and msg.get("table_label"):
                lbl = f"{lbl} {msg['table_label']}"
        lines.append(f"    {alias[msg['from']]}->>{alias[msg['to']]}: {_esc_mermaid(lbl)}")
    if detail["stats"]["messages_hidden"]:
        lines.append(f"    %% còn ẩn {detail['stats']['messages_hidden']} thông điệp")
    return "\n".join(lines) + "\n"


def _load_handler_call_tree(
    conn: sqlite3.Connection,
    handler_pk: int,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, _SeqNode], list[int], int]:
    """BFS `CALLS` từ `handler_pk` (giữ toàn bộ nhánh hợp lệ dù không chạm DB)."""
    raw_steps: list[tuple[int, int | None, int | None, int]] = [(handler_pk, None, None, 0)]
    seen: set[int] = {handler_pk}
    queue: deque[tuple[int, int]] = deque([(handler_pk, 0)])
    filtered_count = 0

    while queue:
        cur_pk, depth = queue.popleft()
        if depth >= MAX_CALL_DEPTH or len(raw_steps) >= MAX_CALL_STEPS:
            continue
        rows = conn.execute(
            "SELECT c.ma_nut_dich AS pk, c.dong_bang_chung AS call_line, t.duong_dan_tuong_doi AS file"
            " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
            " WHERE c.ma_nut_nguon = ? AND c.loai_canh = 'CALLS'"
            "   AND nd.loai_nut IN ('function', 'method') AND nd.la_kiem_thu = 0"
            " ORDER BY COALESCE(c.thu_tu_goi, 2147483647) ASC, c.dong_bang_chung ASC, nd.id_nut ASC",
            (cur_pk,),
        ).fetchall()
        for r in rows:
            nxt = int(r["pk"])
            rel = r["file"]
            if rel == EXTERNAL_FILE or (keep_file is not None and rel is not None and not keep_file(str(rel))):
                filtered_count += 1
                continue
            if nxt in seen:
                continue
            if len(raw_steps) >= MAX_CALL_STEPS:
                break
            seen.add(nxt)
            raw_steps.append((nxt, cur_pk, r["call_line"], len(raw_steps)))
            queue.append((nxt, depth + 1))

    pks = [s[0] for s in raw_steps]
    marks = ",".join("?" * len(pks))
    info_rows = conn.execute(
        f"SELECT n.ma_nut AS pk, n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau AS line, t.duong_dan_tuong_doi AS file"
        f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
        pks,
    ).fetchall()
    info = {int(r["pk"]): r for r in info_rows}
    owners = _owners_by_pk(conn, pks)

    nodes: dict[int, _SeqNode] = {}
    for pk, parent_pk, call_line, order in raw_steps:
        r = info.get(pk)
        if r is None:
            continue
        owner = owners.get(pk)
        lbl = _clean_method_label(str(r["nhan"]), owner, str(r["loai_nut"]))
        role = _infer_code_role(r["file"], owner, is_handler=(pk == handler_pk))
        nodes[pk] = _SeqNode(
            pk=pk,
            node_id=str(r["id_nut"]),
            label=lbl,
            kind=str(r["loai_nut"]),
            file=r["file"],
            line=r["line"],
            owner=owner,
            parent_pk=parent_pk,
            call_line=call_line,
            order=order,
            role=role,
        )
    for node in nodes.values():
        if node.parent_pk is not None and node.parent_pk in nodes:
            nodes[node.parent_pk].children.append(node.pk)
    return nodes, pks, filtered_count


def _load_step_db_accesses(
    conn: sqlite3.Connection,
    reader: _FileLineReader,
    pks: list[int],
    tables_by_pk: dict[int, DbTableRecord],
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, list[dict[str, Any]]], int]:
    if not pks or not tables_by_pk:
        return {}, 0
    marks = ",".join("?" * len(pks))
    rows = conn.execute(
        f"SELECT c.ma_nut_nguon AS src, c.ma_nut_dich AS dst_pk, c.loai_con AS subtype,"
        f"       c.dong_bang_chung AS line, c.muc_tin_cay AS confidence, c.diem_tin_cay AS score,"
        f"       t.duong_dan_tuong_doi AS file"
        f" FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh = 'REFERENCES'"
        f"   AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')"
        f" ORDER BY c.ma_nut_nguon, c.dong_bang_chung, c.ma_nut_dich",
        pks,
    ).fetchall()

    grouped: dict[int, dict[tuple[str, str], dict[str, Any]]] = {}
    filtered = 0
    for r in rows:
        tbl = tables_by_pk.get(int(r["dst_pk"]))
        if tbl is None:
            filtered += 1
            continue
        rel = r["file"]
        if keep_file is not None and rel is not None and not keep_file(str(rel)):
            filtered += 1
            continue
        src = int(r["src"])
        sub = str(r["subtype"])
        tid = f"db:{tbl.full_name}"
        bucket = grouped.setdefault(src, {})
        entry = bucket.setdefault(
            (tid, sub),
            {
                "table": tid,
                "table_label": tbl.name,
                "kind": _SUBTYPE_KIND[sub],
                "ops": set(),
                "file": rel,
                "line": r["line"],
                "score": float(r["score"]),
                "confidence": str(r["confidence"]),
            },
        )
        if sub == "reads_table":
            entry["ops"].add("R")
        elif sub == "writes_table":
            line_text = reader.line(rel, r["line"]) or ""
            entry["ops"].update(classify_write_ops_for_table(line_text, tbl.name, edge_score=float(r["score"])) or ("W",))
        entry["score"] = min(entry["score"], float(r["score"]))
        if str(r["confidence"]) != "EXTRACTED":
            entry["confidence"] = str(r["confidence"])
        if r["line"] is not None and (entry["line"] is None or int(r["line"]) < int(entry["line"])):
            entry["line"] = int(r["line"])

    out: dict[int, list[dict[str, Any]]] = {}
    for src, buckets in grouped.items():
        items = list(buckets.values())
        for it in items:
            it["ops"] = sorted(it["ops"], key=_OP_ORDER.index)
        out[src] = items
    return out, filtered


def _flatten_handler_events(
    nodes: dict[int, _SeqNode],
    accesses: dict[int, list[dict[str, Any]]],
    entry_pk: int,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    far = 1 << 30

    def walk(pk: int) -> None:
        ev: list[tuple[int, int, str, Any]] = []
        for child_pk in nodes[pk].children:
            ev.append((nodes[child_pk].call_line or far, nodes[child_pk].order, "call", child_pk))
        for acc in accesses.get(pk, ()):
            ev.append((acc["line"] or far, far, "access", acc))
        ev.sort(key=lambda item: (item[0], item[1]))
        for _ln, _ord, kind, payload in ev:
            if kind == "call":
                out.append({"kind": "call", "src": pk, "actual": pk, "dst": payload, "collapsed": 0})
                walk(payload)
            else:
                out.append({"kind": payload["kind"], "src": pk, "access": payload})

    walk(entry_pk)
    return out


def _load_route_participants(
    conn: sqlite3.Connection,
    route_pk: int,
    edge_type: str,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[sqlite3.Row], int]:
    extra = ", c.diem_tin_cay AS score" if edge_type == "HTTP_CALLS" else ""
    rows = conn.execute(
        f"SELECT ns.ma_nut AS pk, ns.id_nut, ns.nhan, ns.loai_nut, ns.dong_bat_dau AS line,"
        f"       t.duong_dan_tuong_doi AS file, c.dong_bang_chung AS ev_line, c.muc_tin_cay AS confidence{extra}"
        f" FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        f" WHERE c.ma_nut_dich = ? AND c.loai_canh = ?"
        f" ORDER BY t.duong_dan_tuong_doi, c.dong_bang_chung, ns.id_nut",
        (route_pk, edge_type),
    ).fetchall()
    kept: list[sqlite3.Row] = []
    filtered = 0
    for r in rows:
        f = r["file"]
        if f == EXTERNAL_FILE or (keep_file is not None and f is not None and not keep_file(str(f))):
            filtered += 1
            continue
        kept.append(r)
    return kept, filtered


def _select_kept_code_keys(
    all_code_keys: list[tuple[str, str, str, dict[str, Any]]],
    route_key_tuple: tuple[str, str, str],
    handler_key: tuple[str, str, str] | None,
    first_client_key: tuple[str, str, str] | None,
    raw_events: list[dict[str, Any]],
    nodes: dict[int, _SeqNode],
    tables: list[str],
    *,
    full: bool,
    merged_db: bool,
) -> set[tuple[str, str, str]]:
    ordered_keys = [(k[0], k[1], k[2]) for k in all_code_keys]
    if full:
        return set(ordered_keys)
    db_slots = 0 if not tables else (1 if merged_db else len(tables))
    budget = max(2, COMPACT_LIFELINES - db_slots)
    if len(ordered_keys) <= budget:
        return set(ordered_keys)
    essential: set[tuple[str, str, str]] = {route_key_tuple}
    if handler_key is not None:
        essential.add(handler_key)
    if first_client_key is not None:
        essential.add(first_client_key)
    for ev in raw_events:
        if ev["kind"] != "call":
            nd = nodes[int(ev["src"])]
            essential.add(("code", nd.file or "", nd.owner or ""))
    selected = [k for k in ordered_keys if k in essential][:budget]
    for k in ordered_keys:
        if len(selected) >= budget:
            break
        if k not in selected:
            selected.append(k)
    return set(selected)


def _collect_sequence_messages(
    clients: list[sqlite3.Row],
    client_keys_by_pk: dict[int, tuple[str, str, str]],
    route_key_tuple: tuple[str, str, str],
    r_method: str,
    r_path: str,
    primary_handler: sqlite3.Row | None,
    handler_pk: int | None,
    nodes: dict[int, _SeqNode],
    raw_events: list[dict[str, Any]],
    kept_code_keys: set[tuple[str, str, str]],
) -> tuple[list[dict[str, Any]], int]:
    raw_messages: list[dict[str, Any]] = []
    hidden_messages = 0

    for cr in clients:
        ckey = client_keys_by_pk[int(cr["pk"])]
        if ckey not in kept_code_keys:
            hidden_messages += 1
            continue
        raw_messages.append({
            "kind": "call",
            "from_key": ckey,
            "to_key": route_key_tuple,
            "label": f"{r_method} {r_path}",
            "table": None,
            "table_label": None,
            "ops": [],
            "file": cr["file"],
            "line": cr["ev_line"] or cr["line"],
            "collapsed": 0,
            "confidence": str(cr["confidence"]),
            "weak": float(cr["score"]) < _WEAK_SCORE,
        })

    if primary_handler is not None and handler_pk is not None and handler_pk in nodes:
        hnode = nodes[handler_pk]
        hkey = ("code", hnode.file or "", hnode.owner or "")
        if route_key_tuple in kept_code_keys and hkey in kept_code_keys:
            raw_messages.append({
                "kind": "call",
                "from_key": route_key_tuple,
                "to_key": hkey,
                "label": hnode.label,
                "table": None,
                "table_label": None,
                "ops": [],
                "file": primary_handler["file"],
                "line": primary_handler["ev_line"] or primary_handler["line"],
                "collapsed": 0,
                "confidence": str(primary_handler["confidence"]),
                "weak": False,
            })

        for ev in raw_events:
            if ev["kind"] == "call":
                dst_pk = int(ev["dst"])
                dnode = nodes[dst_pk]
                dst_key = ("code", dnode.file or "", dnode.owner or "")
                if dst_key not in kept_code_keys:
                    continue
                hops, cur = 0, dnode.parent_pk
                while cur is not None and cur in nodes:
                    cnode = nodes[cur]
                    if ("code", cnode.file or "", cnode.owner or "") in kept_code_keys:
                        break
                    hops += 1
                    cur = cnode.parent_pk
                src_key = ("code", nodes[cur].file or "", nodes[cur].owner or "") if (cur is not None and cur in nodes) else hkey
                caller = nodes[int(ev["actual"])]
                raw_messages.append({
                    "kind": "call",
                    "from_key": src_key,
                    "to_key": dst_key,
                    "label": dnode.label,
                    "table": None,
                    "table_label": None,
                    "ops": [],
                    "file": caller.file,
                    "line": dnode.call_line,
                    "collapsed": hops,
                    "confidence": None,
                    "weak": False,
                })
            else:
                snode = nodes[int(ev["src"])]
                src_key = ("code", snode.file or "", snode.owner or "")
                if src_key not in kept_code_keys:
                    hidden_messages += 1
                    continue
                acc = ev["access"]
                raw_messages.append({
                    "kind": acc["kind"],
                    "from_key": src_key,
                    "to_key": ("db", acc["table"], ""),
                    "label": "",
                    "table": acc["table"],
                    "table_label": acc["table_label"],
                    "ops": list(acc["ops"]),
                    "file": acc["file"],
                    "line": acc["line"],
                    "collapsed": 0,
                    "confidence": acc["confidence"],
                    "weak": float(acc["score"]) < _WEAK_SCORE,
                })
    return raw_messages, hidden_messages


def _render_sequence_payload(
    *,
    route_id: str,
    r_method: str,
    r_path: str,
    ctrl_or_mod: str,
    route_file: str | None,
    route_line: int | None,
    primary_handler: sqlite3.Row | None,
    all_code_keys: list[tuple[str, str, str, dict[str, Any]]],
    kept_code_keys: set[tuple[str, str, str]],
    raw_messages: list[dict[str, Any]],
    hidden_messages: int,
    tables: list[str],
    nodes: dict[int, _SeqNode],
    accesses: dict[int, list[dict[str, Any]]],
    steps_filtered: int,
    full: bool,
    merged_db: bool,
) -> dict[str, Any]:
    total_messages = len(raw_messages) + hidden_messages
    shown_raw = raw_messages
    if not full and len(raw_messages) > COMPACT_MESSAGES:
        hidden_messages += len(raw_messages) - COMPACT_MESSAGES
        shown_raw = raw_messages[:COMPACT_MESSAGES]

    key_meta = {(k[0], k[1], k[2]): k[3] for k in all_code_keys}
    used_code_ids: dict[tuple[str, str, str], dict[str, Any]] = {}

    def _ensure_code_id(k: tuple[str, str, str]) -> str:
        if k not in used_code_ids:
            meta = key_meta[k]
            used_code_ids[k] = {
                "id": f"L{len(used_code_ids)}",
                "kind": "code",
                "role": meta["role"],
                "label": meta["label"],
                "file": meta["file"],
            }
        return str(used_code_ids[k]["id"])

    for k0, k1, k2, _m in all_code_keys:
        if (k0, k1, k2) in kept_code_keys:
            _ensure_code_id((k0, k1, k2))

    shown_tables: list[str] = []
    table_labels: dict[str, str] = {}
    out_messages: list[dict[str, Any]] = []
    reads_count = 0
    writes_count = 0
    for idx, msg in enumerate(shown_raw):
        from_id = _ensure_code_id(msg["from_key"])
        to_key = msg["to_key"]
        if to_key[0] == "db":
            tbl_id = to_key[1]
            if tbl_id not in shown_tables:
                shown_tables.append(tbl_id)
                table_labels[tbl_id] = str(msg["table_label"] or tbl_id.removeprefix("db:"))
            to_id = "D" if merged_db else f"T:{tbl_id}"
            if msg["kind"] == "read":
                reads_count += 1
            else:
                writes_count += 1
        else:
            to_id = _ensure_code_id(to_key)
        out_messages.append({
            "index": idx,
            "kind": msg["kind"],
            "from": from_id,
            "to": to_id,
            "label": msg["label"],
            "table": msg["table"],
            "table_label": msg["table_label"],
            "ops": msg["ops"],
            "file": msg["file"],
            "line": msg["line"],
            "collapsed": msg["collapsed"],
            "confidence": msg["confidence"],
            "weak": msg["weak"],
        })

    lifelines: list[dict[str, Any]] = list(used_code_ids.values())
    if merged_db and shown_tables:
        lifelines.append({"id": "D", "kind": "db", "role": "db", "label": "", "file": None, "tables": shown_tables})
    else:
        for tid in shown_tables:
            lifelines.append({
                "id": f"T:{tid}",
                "kind": "db",
                "role": "db",
                "label": table_labels[tid],
                "file": None,
                "tables": [tid],
            })

    steps_total = len(nodes)
    access_steps = sum(1 for pk in nodes if accesses.get(pk))
    detail = {
        "flow": {
            "id": 0,
            "kind": "http",
            "name": f"{r_method} {r_path}",
            "detail": route_id,
            "entry_id": str(primary_handler["id_nut"]) if primary_handler is not None else route_id,
            "entry_label": (
                str(primary_handler["nhan"]) if primary_handler is not None else f"{r_method} {r_path}"
            ),
            "file": primary_handler["file"] if primary_handler is not None else route_file,
            "line": primary_handler["line"] if primary_handler is not None else route_line,
            "block": None,
            "steps": steps_total,
            "access_steps": access_steps,
            "tables": tables,
            "reads": reads_count,
            "writes": writes_count,
            "criticality": 0.0,
            "truncated": hidden_messages > 0,
        },
        "lifelines": lifelines,
        "messages": out_messages,
        "compact": not full,
        "truncated": hidden_messages > 0,
        "stats": {
            "messages_total": total_messages,
            "messages_shown": len(out_messages),
            "messages_hidden": hidden_messages,
            "lifelines_shown": len(lifelines),
            "tables": len(tables),
            "steps_total": steps_total,
            "access_steps": access_steps,
            "steps_filtered": steps_filtered,
        },
    }
    return {
        "route": {
            "id": route_id,
            "method": r_method,
            "path": r_path,
            "controller_or_module": ctrl_or_mod,
            "file": route_file,
            "line": route_line,
        },
        "detail": detail,
        "mermaid": _render_route_mermaid(detail),
    }


def route_sequence(
    store: GraphStore,
    root: Path,
    route_id: str,
    *,
    full: bool = False,
    keep_file: Callable[[str], bool] | None = None,
    include_contract: bool = False,
) -> dict[str, Any] | None:
    """Dựng sơ đồ tuần tự cho một HTTP route (hỗ trợ cả route chạm 0 bảng DB)."""
    conn = store.conn
    route_row = conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.id_nut = ? AND n.loai_nut = ?",
        (route_id, NodeKind.ROUTE.value),
    ).fetchone()
    if route_row is None:
        return None
    route_file = route_row["file"]
    if route_file == EXTERNAL_FILE or (keep_file is not None and route_file is not None and not keep_file(str(route_file))):
        return None

    route_pk = int(route_row["ma_nut"])
    r_method, r_path, _r_key = _parse_route_identity(str(route_row["nhan"]), str(route_row["ten_day_du"]))
    reader = _FileLineReader(root)
    _, tables_by_pk = _allowed_tables_map(store, keep_file)

    clients, client_filtered = _load_route_participants(conn, route_pk, "HTTP_CALLS", keep_file)
    handlers, handler_filtered = _load_route_participants(conn, route_pk, "HANDLES", keep_file)
    steps_filtered = client_filtered + handler_filtered

    primary_handler = handlers[0] if handlers else None
    handler_pk = int(primary_handler["pk"]) if primary_handler is not None else None
    owner_map = _owners_by_pk(conn, [int(c["pk"]) for c in clients] + ([handler_pk] if handler_pk is not None else []))
    ctrl_or_mod = _derive_module_name(owner_map.get(handler_pk) if handler_pk is not None else None, route_file)

    nodes: dict[int, _SeqNode] = {}
    accesses: dict[int, list[dict[str, Any]]] = {}
    raw_events: list[dict[str, Any]] = []
    if handler_pk is not None:
        nodes, call_pks, tree_filtered = _load_handler_call_tree(conn, handler_pk, keep_file)
        accesses, db_filtered = _load_step_db_accesses(conn, reader, call_pks, tables_by_pk, keep_file)
        steps_filtered += tree_filtered + db_filtered
        if handler_pk in nodes:
            raw_events = _flatten_handler_events(nodes, accesses, handler_pk)

    all_code_keys: list[tuple[str, str, str, dict[str, Any]]] = []
    seen_code_keys: set[tuple[str, str, str]] = set()

    def _register_code_key(key: tuple[str, str, str], label: str, file_val: str | None, role: str) -> None:
        if key not in seen_code_keys:
            seen_code_keys.add(key)
            all_code_keys.append((key[0], key[1], key[2], {"label": label, "file": file_val, "role": role}))

    client_keys_by_pk: dict[int, tuple[str, str, str]] = {}
    for cr in clients:
        cpk = int(cr["pk"])
        cowner = owner_map.get(cpk)
        cfile = cr["file"] or ""
        ckey = ("client", cfile, cowner or "")
        client_keys_by_pk[cpk] = ckey
        _register_code_key(ckey, cowner or (PurePosixPath(cfile).stem if cfile else str(cr["nhan"])), cr["file"], "client")

    route_key_tuple = ("route", route_id, "")
    _register_code_key(route_key_tuple, f"{r_method} {r_path}", route_file, "route")

    handler_key: tuple[str, str, str] | None = None
    if handler_pk is not None and handler_pk in nodes:
        hnode = nodes[handler_pk]
        handler_key = ("code", hnode.file or "", hnode.owner or "")
        _register_code_key(handler_key, hnode.owner or (PurePosixPath(hnode.file).stem if hnode.file else hnode.label), hnode.file, hnode.role)
        for ev in raw_events:
            if ev["kind"] == "call":
                dst = nodes[ev["dst"]]
                dkey = ("code", dst.file or "", dst.owner or "")
                _register_code_key(dkey, dst.owner or (PurePosixPath(dst.file).stem if dst.file else dst.label), dst.file, dst.role)

    tables = list(dict.fromkeys(ev["access"]["table"] for ev in raw_events if ev["kind"] != "call"))
    merged_db = not full and len(tables) > 0 and (len(all_code_keys) + len(tables)) > COMPACT_LIFELINES
    first_client_key = client_keys_by_pk[int(clients[0]["pk"])] if clients else None
    kept_code_keys = _select_kept_code_keys(
        all_code_keys, route_key_tuple, handler_key, first_client_key, raw_events, nodes, tables,
        full=full, merged_db=merged_db,
    )

    raw_messages, hidden_messages = _collect_sequence_messages(
        clients, client_keys_by_pk, route_key_tuple, r_method, r_path,
        primary_handler, handler_pk, nodes, raw_events, kept_code_keys,
    )

    payload = _render_sequence_payload(
        route_id=route_id,
        r_method=r_method,
        r_path=r_path,
        ctrl_or_mod=ctrl_or_mod,
        route_file=route_file,
        route_line=route_row["dong_bat_dau"],
        primary_handler=primary_handler,
        all_code_keys=all_code_keys,
        kept_code_keys=kept_code_keys,
        raw_messages=raw_messages,
        hidden_messages=hidden_messages,
        tables=tables,
        nodes=nodes,
        accesses=accesses,
        steps_filtered=steps_filtered,
        full=full,
        merged_db=merged_db,
    )
    if include_contract:
        handles_by_route, calls_by_route, _ = _load_route_relations(conn, [route_pk], keep_file)
        h_rows = handles_by_route.get(route_pk, [])
        h_primary = h_rows[0] if h_rows else None
        if h_primary is not None:
            owner_info = _owner_pks_by_pk(conn, [int(h_primary["handler_pk"])]).get(int(h_primary["handler_pk"]))
            mws, in_dto, out_dto = _collect_middlewares_and_dtos(
                conn,
                reader,
                int(h_primary["handler_pk"]),
                h_primary["handler_file"],
                h_primary["handler_line"],
                h_primary["handler_sig"],
                owner_info,
                keep_file,
            )
            fw_raw = str(h_primary["loai_con"] or "").removeprefix("http.")
            h_obj = {
                "id": str(h_primary["handler_id"]),
                "label": str(h_primary["handler_label"]),
                "file": h_primary["handler_file"],
                "line": h_primary["handler_line"],
            }
        else:
            mws, in_dto, out_dto, fw_raw, h_obj = [], [], [], "", None
        payload["contract"] = _build_route_contract(
            conn,
            reader,
            route_id=route_id,
            r_method=r_method,
            r_path=r_path,
            framework=_FRAMEWORK_LABELS.get(fw_raw, fw_raw or "http"),
            fw_raw=fw_raw,
            ctrl_or_mod=ctrl_or_mod,
            middlewares=mws,
            input_dto=in_dto,
            output_dto=out_dto,
            handler_obj=h_obj,
            clients_rows=calls_by_route.get(route_pk, []),
            keep_file=keep_file,
        )
    return payload
