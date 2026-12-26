"""Dò điểm vào (entry points) cho các luồng thực thi (F11)."""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

MAIN_NAME_RE = re.compile(r"^(main|__main__|bootstrap|lambda_handler|handler)$")
ROUTE_RE = re.compile(
    r"^@?\w*\.?(get|post|put|delete|patch|route|all)\b|^@(Get|Post|Put|Delete|Patch|All|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|Controller|HttpGet|HttpPost|HttpPut|HttpDelete|HttpPatch)\b",
    re.IGNORECASE,
)
_MOCK_PATCH_RE = re.compile(r"^@(?:[\w.]*\.)?mock\.patch(?:\.\w+)?\b|^@patch(?:\.\w+)?\b")
CLI_RE = re.compile(r"^@\w*\.?(command|group)\b|^@click\.")
EVENT_RE = re.compile(
    r"^@(Subscribe|SubscribeMessage|EventPattern|MessagePattern|OnEvent|Cron|Interval|KafkaListener|\w+\.(task|on_event|middleware|exception_handler))\b"
)
EVENT_NAME_RE = re.compile(r"^(on_|handle_|on[A-Z])")
_NEXT_ROUTE_PATH_RE = re.compile(r"(?:^|/)app(?:/[^/]+)*/route\.[cm]?[jt]sx?$")
_NEXT_PAGE_PATH_RE = re.compile(r"(?:^|/)app(?:/[^/]+)*/(?:page|layout)\.[cm]?[jt]sx?$")
_NEXT_HTTP_METHODS = frozenset({"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"})
_USE_SERVER_DIRECTIVE_RE = re.compile(r"""^\s*['"]use server['"]\s*;?$""")
_EXPRESS_REGISTER_RE = re.compile(r"\b(?:app|router)\s*\.\s*(?:get|post|put|delete|patch|all|use)\s*\([^;\n]*\b")
_FLUTTER_ROUTE_CALL_RE = re.compile(r"\b(?:GoRoute|MaterialApp)\b")
_JS_TS_EXTS = (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts")
_MAX_ENTRY_FILE_BYTES = 2 * 1024 * 1024
_NODE_CLI_NAMES = frozenset({"cli", "run", "start", "execute", "runCli", "run_cli", "parseArgs", "program"})
_BIN_WORKSPACE_DIRS = ("packages", "apps", "cli", "tools")


def _strip_dot_slash(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _add_bin_variants(mapping: dict[str, str], pkg_prefix: str, rel_target: str, bin_name: str) -> None:
    norm = _strip_dot_slash(rel_target)
    if not norm:
        return
    full = f"{pkg_prefix}/{norm}" if pkg_prefix else norm
    mapping.setdefault(full, bin_name)
    # Build outputs like dist/cli.js or build/bin/index.mjs often correspond to src/cli.ts / src/bin/index.ts
    for out_dir in ("dist/", "build/", "out/", "lib/"):
        if norm.startswith(out_dir):
            tail = norm[len(out_dir):]
            stem, ext = posixpath.splitext(tail)
            if ext.lower() in (".js", ".mjs", ".cjs"):
                for src_dir in ("src/", ""):
                    for src_ext in (".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"):
                        cand = f"{pkg_prefix}/{src_dir}{stem}{src_ext}" if pkg_prefix else f"{src_dir}{stem}{src_ext}"
                        mapping.setdefault(cand, bin_name)
    stem, ext = posixpath.splitext(norm)
    if ext.lower() in (".js", ".mjs", ".cjs"):
        for src_ext in (".ts", ".tsx", ".mts", ".cts"):
            cand = f"{pkg_prefix}/{stem}{src_ext}" if pkg_prefix else f"{stem}{src_ext}"
            mapping.setdefault(cand, bin_name)


def _discover_node_bin_files(root: Path) -> dict[str, str]:
    """Đọc trường `"bin"` từ `package.json` gốc và các gói con cấp 1 để nhận diện điểm vào CLI Node/TS."""
    pkg_files: list[tuple[Path, str]] = []
    root_pkg = root / "package.json"
    if root_pkg.is_file():
        pkg_files.append((root_pkg, ""))
    for ws in _BIN_WORKSPACE_DIRS:
        ws_dir = root / ws
        if not ws_dir.is_dir():
            continue
        try:
            for child in sorted(ws_dir.iterdir(), key=lambda p: p.name):
                if child.is_dir() and not child.is_symlink():
                    sub_pkg = child / "package.json"
                    if sub_pkg.is_file():
                        pkg_files.append((sub_pkg, f"{ws}/{child.name}"))
        except OSError:
            continue

    mapping: dict[str, str] = {}
    for pkg_path, pkg_prefix in pkg_files[:64]:
        try:
            if pkg_path.stat().st_size > 512_000:
                continue
            data = json.loads(pkg_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        bin_val = data.get("bin")
        pkg_name = str(data.get("name") or pkg_prefix or root.name).rsplit("/", 1)[-1]
        if isinstance(bin_val, str) and bin_val.strip():
            _add_bin_variants(mapping, pkg_prefix, bin_val, pkg_name)
        elif isinstance(bin_val, dict):
            for cmd_name, target in bin_val.items():
                if isinstance(cmd_name, str) and isinstance(target, str) and target.strip():
                    _add_bin_variants(mapping, pkg_prefix, target, cmd_name.strip() or pkg_name)
    return mapping


@dataclass(frozen=True)
class EntryPoint:
    pk: int
    node_id: str
    label: str
    qualified_name: str
    kind: str
    detail: str | None


def _paren_delta(line: str) -> int:
    """Chênh lệch `(số ngoặc đóng - số ngoặc mở)` ngoài chuỗi/chú thích để gom decorator nhiều dòng ngược từ dưới lên."""
    delta = 0
    quote: str | None = None
    escaped = False
    for idx, ch in enumerate(line):
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch == "#" or (ch == "/" and idx + 1 < len(line) and line[idx + 1] == "/"):
            break
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch in (")", "]", "}"):
            delta += 1
        elif ch in ("(", "[", "{"):
            delta -= 1
    return delta


def decorators_above(lines: list[str], line_start: int) -> list[str]:
    """Các decorator ngay trên hàm (gom cả decorator nhiều dòng), gần hàm nhất đứng trước, tối đa 6 decorator.

    Dừng ở dòng rỗng hoặc dòng mã thông thường không thuộc decorator.
    """
    out: list[str] = []
    buf: list[str] = []
    depth = 0
    limit = max(-1, line_start - 2 - 30)
    for idx in range(line_start - 2, limit, -1):
        if idx >= len(lines):
            continue
        line = lines[idx].strip()
        if depth == 0:
            if not line:
                break
            if line.startswith("@"):
                out.append(line)
                if len(out) == 6:
                    break
                continue
            delta = _paren_delta(line)
            if delta > 0:
                buf = [line]
                depth = delta
                continue
            break
        if not line or line.startswith(("#", "//")):
            continue
        buf.append(line)
        depth += _paren_delta(line)
        if depth <= 0:
            if line.startswith("@"):
                out.append(" ".join(reversed(buf)))
                buf = []
                depth = 0
                if len(out) == 6:
                    break
            else:
                break
    return out


@dataclass(frozen=True)
class _FileEntryScan:
    file_lines: dict[str, list[str]]
    express_lines: dict[str, list[str]]
    flutter_lines: dict[str, list[str]]
    export_default_lines: dict[str, list[str]]
    server_action_lines: dict[str, list[str]]
    node_shebang_files: set[str]


def _prescan_entry_files(rel_paths: Iterable[str], root: Path) -> _FileEntryScan:
    file_lines: dict[str, list[str]] = {}
    express_lines: dict[str, list[str]] = {}
    flutter_lines: dict[str, list[str]] = {}
    export_default_lines: dict[str, list[str]] = {}
    server_action_lines: dict[str, list[str]] = {}
    node_shebang_files: set[str] = set()

    for rel_path in rel_paths:
        full_path = root / rel_path
        lines: list[str] = []
        if full_path.is_file():
            try:
                if full_path.stat().st_size <= _MAX_ENTRY_FILE_BYTES:
                    lines = full_path.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                lines = []
        file_lines[rel_path] = lines
        if not lines:
            continue
        low_path = rel_path.lower()
        if low_path.endswith(_JS_TS_EXTS):
            express_hits = [ln for ln in lines if _EXPRESS_REGISTER_RE.search(ln)]
            if express_hits:
                express_lines[rel_path] = express_hits
            if _NEXT_PAGE_PATH_RE.search(rel_path):
                ed_hits = [ln for ln in lines if "export default" in ln]
                if ed_hits:
                    export_default_lines[rel_path] = ed_hits
            if any(_USE_SERVER_DIRECTIVE_RE.match(ln) for ln in lines[:5]):
                sa_hits = [ln for ln in lines if "export" in ln and "function " in ln]
                if sa_hits:
                    server_action_lines[rel_path] = sa_hits
            if lines[0].startswith("#!") and any(tok in lines[0] for tok in ("node", "tsx", "ts-node", "bun")):
                node_shebang_files.add(rel_path)
        elif low_path.endswith(".dart"):
            fl_hits = [ln for ln in lines if _FLUTTER_ROUTE_CALL_RE.search(ln)]
            if fl_hits:
                flutter_lines[rel_path] = fl_hits

    return _FileEntryScan(
        file_lines=file_lines,
        express_lines=express_lines,
        flutter_lines=flutter_lines,
        export_default_lines=export_default_lines,
        server_action_lines=server_action_lines,
        node_shebang_files=node_shebang_files,
    )


def _match_route_detail(
    c: sqlite3.Row,
    rel_file: str,
    name: str,
    lines: list[str],
    decs: list[str],
    scan: _FileEntryScan,
) -> str | None:
    dec = next((d for d in decs if ROUTE_RE.search(d) and not _MOCK_PATCH_RE.search(d)), None)
    if dec:
        return dec.lstrip("@").strip()[:200]
    if lines and c["handles_route"]:
        return str(c["handles_route"])[:200]
    if _NEXT_ROUTE_PATH_RE.search(rel_file) and name in _NEXT_HTTP_METHODS:
        return f"nextjs:{name}"
    if rel_file in scan.export_default_lines and any(name in ln for ln in scan.export_default_lines[rel_file]):
        return f"nextjs:page:{name}"
    if rel_file in scan.server_action_lines and any(
        f"function {name}" in ln for ln in scan.server_action_lines[rel_file]
    ):
        return f"nextjs:server_action:{name}"
    if rel_file in scan.express_lines or rel_file in scan.flutter_lines:
        name_pat = re.compile(rf"\b{re.escape(name)}\b")
        if rel_file in scan.express_lines and any(name_pat.search(ln) for ln in scan.express_lines[rel_file]):
            return f"express:{name}"
        if rel_file in scan.flutter_lines and any(name_pat.search(ln) for ln in scan.flutter_lines[rel_file]):
            return f"flutter:{name}"
    return None


def _classify_entry_candidate(
    c: sqlite3.Row,
    scan: _FileEntryScan,
    node_bin_files: dict[str, str],
) -> tuple[str | None, str | None]:
    rel_file = c["file"]
    lines = scan.file_lines.get(rel_file, [])
    decs = decorators_above(lines, c["dong_bat_dau"]) if c["dong_bat_dau"] else []
    label = c["nhan"]
    # Nhãn nút của pipeline vendor có `()` (`main()`); luật đặt tên khớp theo tên trần như đường cũ.
    name = label[:-2] if label.endswith("()") else label

    if MAIN_NAME_RE.match(name):
        return "main", None
    route_detail = _match_route_detail(c, rel_file, name, lines, decs, scan)
    if route_detail is not None:
        return "route", route_detail
    if dec := next((d for d in decs if CLI_RE.search(d)), None):
        return "cli", dec.lstrip("@").strip()[:200]
    if (rel_file in node_bin_files or rel_file in scan.node_shebang_files) and (
        not c["has_caller"] or name in _NODE_CLI_NAMES
    ):
        bin_label = node_bin_files.get(rel_file) or posixpath.splitext(posixpath.basename(rel_file))[0]
        return "cli", f"bin:{bin_label}"[:200]
    if (dec := next((d for d in decs if EVENT_RE.search(d)), None)) or EVENT_NAME_RE.match(name):
        return "event", (dec.lstrip("@").strip()[:200] if dec else None)
    if not c["has_caller"]:
        return "root", None
    return None, None


def detect_entry_points(conn: sqlite3.Connection, root: Path, *, only_temp_pks: bool = False) -> list[EntryPoint]:
    """Dò các điểm vào từ đồ thị và tệp nguồn, sắp theo node_id. `only_temp_pks`: chỉ xét các nút có khoá trong temp._pks."""
    sql = """
    SELECT n.ma_nut, n.id_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, t.duong_dan_tuong_doi AS file,
           EXISTS (
               SELECT 1 FROM canh c_in
               JOIN nut nc ON nc.ma_nut = c_in.ma_nut_nguon
               WHERE c_in.loai_canh = 'CALLS'
                 AND c_in.ma_nut_dich = n.ma_nut
                 AND nc.loai_nut IN ('function', 'method')
                 AND nc.la_kiem_thu = 0
           ) AS has_caller,
           (
               SELECT COALESCE(r.nhan, c_h.loai_con)
               FROM canh c_h
               JOIN nut r ON r.ma_nut = c_h.ma_nut_dich
               WHERE c_h.loai_canh = 'HANDLES'
                 AND c_h.ma_nut_nguon = n.ma_nut
               LIMIT 1
           ) AS handles_route
    FROM nut n
    JOIN tep t ON t.ma_tep = n.ma_tep
    WHERE n.loai_nut IN ('function', 'method')
      AND n.la_kiem_thu = 0
      AND n.nhan NOT IN ('constructor', '__init__')
      AND EXISTS (
          SELECT 1 FROM canh c_out
          JOIN nut nd ON nd.ma_nut = c_out.ma_nut_dich
          WHERE c_out.loai_canh = 'CALLS'
            AND c_out.ma_nut_nguon = n.ma_nut
            AND nd.loai_nut IN ('function', 'method')
            AND nd.la_kiem_thu = 0
      )
    """
    if only_temp_pks:
        sql += " AND n.ma_nut IN (SELECT pk FROM temp._pks)"
    candidates = conn.execute(sql).fetchall()

    # Gom theo tệp để chỉ đọc mỗi tệp một lần
    by_file: dict[str, list[sqlite3.Row]] = {}
    for c in candidates:
        by_file.setdefault(c["file"], []).append(c)

    node_bin_files = _discover_node_bin_files(root)
    scan = _prescan_entry_files(by_file.keys(), root)

    out: list[EntryPoint] = []
    for c in candidates:
        kind, detail = _classify_entry_candidate(c, scan, node_bin_files)
        if kind is not None:
            out.append(
                EntryPoint(
                    pk=c["ma_nut"],
                    node_id=c["id_nut"],
                    label=c["nhan"],
                    qualified_name=c["ten_day_du"],
                    kind=kind,
                    detail=detail,
                )
            )

    out.sort(key=lambda e: e.node_id)
    return out
