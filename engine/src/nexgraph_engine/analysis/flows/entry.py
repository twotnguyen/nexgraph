"""Dò điểm vào (entry points) cho các luồng thực thi (F11)."""
from __future__ import annotations

import re
import sqlite3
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

    file_lines: dict[str, list[str]] = {}
    for rel_path in by_file:
        full_path = root / rel_path
        if full_path.is_file():
            try:
                file_lines[rel_path] = full_path.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                file_lines[rel_path] = []
        else:
            file_lines[rel_path] = []

    out: list[EntryPoint] = []
    for c in candidates:
        lines = file_lines.get(c["file"], [])
        decs = decorators_above(lines, c["dong_bat_dau"]) if c["dong_bat_dau"] else []
        label = c["nhan"]
        # Nhãn nút của pipeline vendor có `()` (`main()`); luật đặt tên khớp theo tên trần như đường cũ.
        name = label[:-2] if label.endswith("()") else label

        kind: str | None = None
        detail: str | None = None

        # 1. main
        if MAIN_NAME_RE.match(name):
            kind = "main"
            detail = None
        # 2. route (decorator NestJS/FastAPI/Flask/Spring/ASP.NET, cạnh HANDLES, Next.js App Router, Express, Flutter)
        elif dec := next((d for d in decs if ROUTE_RE.search(d) and not _MOCK_PATCH_RE.search(d)), None):
            kind = "route"
            detail = dec.lstrip("@").strip()[:200]
        elif lines and c["handles_route"]:
            kind = "route"
            detail = str(c["handles_route"])[:200]
        elif _NEXT_ROUTE_PATH_RE.search(c["file"]) and name in _NEXT_HTTP_METHODS:
            kind = "route"
            detail = f"nextjs:{name}"
        elif _NEXT_PAGE_PATH_RE.search(c["file"]) and any(
            "export default" in ln and name in ln for ln in lines
        ):
            kind = "route"
            detail = f"nextjs:page:{name}"
        elif lines and any(_USE_SERVER_DIRECTIVE_RE.match(ln) for ln in lines[:5]) and any(
            f"function {name}" in ln and "export" in ln for ln in lines
        ):
            kind = "route"
            detail = f"nextjs:server_action:{name}"
        elif any(
            _EXPRESS_REGISTER_RE.search(ln) and re.search(rf"\b{re.escape(name)}\b", ln)
            for ln in lines
        ):
            kind = "route"
            detail = f"express:{name}"
        elif c["file"].endswith(".dart") and any(
            _FLUTTER_ROUTE_CALL_RE.search(ln) and re.search(rf"\b{re.escape(name)}\b", ln)
            for ln in lines
        ):
            kind = "route"
            detail = f"flutter:{name}"
        # 3. cli
        elif dec := next((d for d in decs if CLI_RE.search(d)), None):
            kind = "cli"
            detail = dec.lstrip("@").strip()[:200]
        # 4. event
        elif (dec := next((d for d in decs if EVENT_RE.search(d)), None)) or EVENT_NAME_RE.match(name):
            kind = "event"
            detail = dec.lstrip("@").strip()[:200] if dec else None
        # 5. root
        elif not c["has_caller"]:
            kind = "root"
            detail = None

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
