"""Liên kết tĩnh khóa cấu hình (`CONFIG_KEY`) → điểm đọc mã nguồn và bảng SQL/ORM → Entity/Repository (2C).

Bảo mật nghiêm ngặt: với `.env` / `.env.*`, CHỈ trích tên khoá (phần trước `=`), TUYỆT ĐỐI không đọc/lưu
giá trị bí mật vào đồ thị SQLite hay log.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id, node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

VIRTUAL_CONFIG_FILE = EXTERNAL_FILE
_MAX_SCAN_BYTES = 1 * 1024 * 1024

_ENV_KEY_LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Z][A-Z0-9_]{1,80})\s*=")
_YAML_KEY_LINE_RE = re.compile(r"^(\s*)([A-Za-z_][A-Za-z0-9_-]{1,60})\s*:")

# Điểm đọc cấu hình trong mã nguồn (TS/JS/Python/C#/Dart/Go/Rust/Java/Ruby/PHP)
_CONFIG_READ_PATTERNS = (
    re.compile(r"\bprocess\.env\.([A-Z][A-Z0-9_]{1,80})\b"),
    re.compile(r"""\bprocess\.env\s*\[\s*['"]([A-Z][A-Z0-9_]{1,80})['"]\s*\]"""),
    re.compile(r"\bimport\.meta\.env\.([A-Z][A-Z0-9_]{1,80})\b"),
    re.compile(r"""\bos\.getenv\s*\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]"""),
    re.compile(r"""\bos\.environ(?:\.get)?\s*[\(\[]\s*['"]([A-Z][A-Z0-9_]{1,80})['"]"""),
    re.compile(r"""\bconfigService\.get(?:<[^>]+>)?\s*\(\s*['"]([A-Za-z0-9_.:-]{2,80})['"]"""),
    re.compile(r"""\bConfiguration\s*\[\s*"([A-Za-z0-9_.:-]{2,80})"\s*\]"""),
    re.compile(r"""\bString\.fromEnvironment\s*\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]"""),
    re.compile(r"""\bos\.(?:Getenv|LookupEnv)\s*\(\s*"([A-Z][A-Z0-9_]{1,80})" """.rstrip()),
    re.compile(r"""\b(?:std::)?env::var\s*\(\s*"([A-Z][A-Z0-9_]{1,80})" """.rstrip()),
    re.compile(r"""\bSystem\.getenv\s*\(\s*"([A-Z][A-Z0-9_]{1,80})" """.rstrip()),
    re.compile(r"""\bENV\s*(?:\[|\.fetch\s*\()\s*['"]([A-Z][A-Z0-9_]{1,80})['"]"""),
    re.compile(r"""\b(?:getenv|env)\s*\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]"""),
)

# Tham chiếu bảng SQL / Prisma / SQLAlchemy / TypeORM trong lớp Entity/Repository
_ORM_ENTITY_PATTERNS = (
    re.compile(r"""@Entity\s*\(\s*\{\s*[^}]*?\bname\s*:\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"][^}]*?\bschema\s*:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]"""),
    re.compile(r"""@Entity\s*\(\s*\{\s*[^}]*?\bschema\s*:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"][^}]*?\bname\s*:\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]"""),
    re.compile(r"""@Entity\s*\(\s*(?:['"]([A-Za-z_][A-Za-z0-9_.]*)['"]|\{\s*name\s*:\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"])"""),
    re.compile(r"""__tablename__\s*=\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]"""),
    re.compile(r"""\bTable\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"](?:\s*,\s*[^)]*?\bschema\s*=\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"])?"""),
    re.compile(r"""\[Table\s*\(\s*"([A-Za-z_][A-Za-z0-9_.]*)"(?:\s*,\s*Schema\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)")?\s*\)\]"""),
)
_SQL_VERB_GUARD_RE = re.compile(
    r"""(?:\bSELECT\b[\s\S]*?\bFROM\b|\bDELETE\s+FROM\b|\bINSERT\s+(?:OR\s+\w+\s+)?INTO\b|\bUPDATE\s+[`"\[]?[A-Za-z_]\w*[`"\]]?\s+SET\b|\b(?:INNER|LEFT|RIGHT|FULL|CROSS)?\s*JOIN\b)""",
    re.IGNORECASE,
)
_IMPORT_LINE_RE = re.compile(r"^\s*(?:from\s+\S+\s+import\b|import\s+[\s\S]*\bfrom\s+['\"`]|export\s+[\s\S]*\bfrom\s+['\"`])")
_ORM_SQL_QUERY_RE = re.compile(
    r"""\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:[`"\[]?(?P<schema>[A-Za-z_][A-Za-z0-9_]*)[`"\]]?\s*\.\s*)?[`"\[]?(?P<table>[A-Za-z_][A-Za-z0-9_]{1,64})[`"\]]?\b""",
    re.IGNORECASE,
)
_ORM_QUERY_PATTERNS = (
    re.compile(r"""\bprisma\.([A-Za-z_][A-Za-z0-9_]*)\.(?:findMany|findUnique|findFirst|create|update|delete|upsert|count)\b"""),
    re.compile(r"""@InjectRepository\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)"""),
)
_DYNAMIC_SQL_LINE_RE = re.compile(
    r"""`[^`]*\$\{|['"][^'"]*\b(?:FROM|INTO|UPDATE|JOIN)\b[^'"]*['"]\s*\+|\bf['"][^'"]*\{""",
    re.IGNORECASE,
)
_PY_TABLE_ARGS_SCHEMA_RE = re.compile(r"""__table_args__\s*=\s*\{[^}]*['"]schema['"]\s*:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]""")
_ORM_SCHEMA_OPTION_RE = re.compile(r"""\bschema\s*[:=]\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]""")
_SQL_KEYWORDS = frozenset({"select", "where", "values", "set", "table", "index", "null", "true", "false", "dual"})


def _read_text(path: Path) -> str | None:
    try:
        if not path.is_file() or path.is_symlink() or path.stat().st_size > _MAX_SCAN_BYTES:
            return None
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _flatten_json_keys(obj: object, prefix: str = "") -> list[str]:
    keys: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            full = f"{prefix}:{k}" if prefix else str(k)
            if isinstance(v, dict):
                keys.extend(_flatten_json_keys(v, full))
            else:
                keys.append(full)
                if ":" in full:
                    keys.append(str(k))
    return keys


def _extract_yaml_keys(text: str) -> list[str]:
    keys: list[str] = []
    stack: list[tuple[int, str]] = []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = _YAML_KEY_LINE_RE.match(line)
        if not m:
            continue
        indent, key = len(m.group(1)), m.group(2)
        while stack and stack[-1][0] >= indent:
            stack.pop()
        stack.append((indent, key))
        keys.append(key)
        if len(stack) > 1:
            keys.append(".".join(k for _, k in stack))
            keys.append(":".join(k for _, k in stack))
    return keys


def _discover_config_keys(root: Path) -> dict[str, tuple[str, int]]:
    """Thu thập `{ten_khoa: (ten_tep_dinh_nghia, dong)}` từ `.env*`, `config.yaml`, `appsettings.json` (0 giá trị)."""
    found: dict[str, tuple[str, int]] = {}
    candidates = [
        ".env", ".env.example", ".env.sample", ".env.template", ".env.local.example",
        "config.yaml", "config.yml", "config/config.yaml", "config/config.yml",
        "appsettings.json", "appsettings.Development.json",
    ]
    # Hỗ trợ monorepo: kiểm thêm `.env.example` / `config.yaml` trong một tầng con của `apps/`, `services/`, `packages/`.
    for parent_name in ("apps", "services", "packages"):
        parent = root / parent_name
        if parent.is_dir() and not parent.is_symlink():
            try:
                for child in sorted(parent.iterdir()):
                    if child.is_dir() and not child.is_symlink():
                        for fname in (".env", ".env.example", ".env.sample", "config.yaml", "appsettings.json"):
                            if (child / fname).is_file():
                                candidates.append(f"{parent_name}/{child.name}/{fname}")
            except OSError:
                pass
    for rel in candidates:
        path = root / rel
        text = _read_text(path)
        if text is None:
            continue
        base = path.name.lower()
        if base.startswith(".env"):
            for lineno, line in enumerate(text.splitlines(), start=1):
                m = _ENV_KEY_LINE_RE.match(line)
                if m:
                    # CHỈ giữ tên khoá m.group(1), TUYỆT ĐỐI không lưu phần giá trị sau `=`.
                    found.setdefault(m.group(1), (rel, lineno))
        elif base.endswith((".yaml", ".yml")):
            for key in _extract_yaml_keys(text):
                found.setdefault(key, (rel, 1))
        elif base.endswith(".json"):
            try:
                data = json.loads(text)
            except ValueError:
                continue
            for key in _flatten_json_keys(data):
                found.setdefault(key, (rel, 1))
    return found


def _ensure_virtual_config_file(store: GraphStore, keys: list[str]) -> str:
    """Dùng tệp `<external>` chuẩn của kho để chứa nút `CONFIG_KEY` (thoả RB11 mà không rò tệp ảo `nguon://` vào `tep`/overview/arch/dead_code)."""
    vpath = EXTERNAL_FILE
    fid = file_node_id(vpath)
    if store.file_record(vpath) is None:
        run_row = store.conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()
        run_id = int(run_row[0]) if run_row and run_row[0] is not None else store.begin_run(files_total=0, kind="tang_dan")
        blob = "\n".join(sorted(keys)).encode("utf-8")
        store.add_file(run_id, FileRec(vpath, "external", len(blob), int(time.time()), hashlib.sha256(blob).hexdigest()))
    if store.get_node(fid) is None:
        store.add_nodes([
            Node(
                id=fid, kind=NodeKind.FILE, label=vpath, qualified_name=vpath, file=vpath,
                origin=Origin.AST, id_graphify=compute_id_graphify(vpath, vpath, NodeKind.FILE),
            )
        ])
    return vpath


def _node_for_line(
    store: GraphStore,
    rel_path: str,
    line: int,
    *,
    prefer_class: bool = False,
) -> tuple[str | None, int]:
    rows = store.conn.execute(
        "SELECT n.id_nut, n.loai_nut, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ?",
        (rel_path,),
    ).fetchall()
    fid: str | None = None
    matches: list[tuple[int, int, str, int]] = []
    for r in rows:
        nid, kind, start, end = str(r[0]), str(r[1]), r[2], r[3]
        if kind == NodeKind.FILE.value:
            fid = nid
            continue
        if start is None or end is None:
            continue
        s, e = int(start), int(end)
        if prefer_class and kind == NodeKind.CLASS.value and s - 5 <= line <= e:
            matches.append((0, e - s, nid, min(max(line, s), e)))
        elif s <= line <= e and kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.CLASS.value):
            prio = 1 if (prefer_class and kind == NodeKind.CLASS.value) else (2 if kind != NodeKind.CLASS.value else 3)
            matches.append((prio, e - s, nid, line))
    if matches:
        matches.sort(key=lambda x: (x[0], x[1]))
        return matches[0][2], matches[0][3]
    return (fid, max(1, line)) if fid is not None else (None, max(1, line))


def _link_config_keys(store: GraphStore, root: Path, code_files: list[str]) -> int:
    defined = _discover_config_keys(root)
    if not defined:
        return 0
    # Tìm các điểm đọc khớp với khoá đã định nghĩa
    reads: list[tuple[str, int, str]] = []  # (rel_path, line, key_name)
    for rel in code_files:
        text = _read_text(root / rel)
        if not text:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            for pat in _CONFIG_READ_PATTERNS:
                for m in pat.finditer(line):
                    key = m.group(1)
                    if key in defined:
                        reads.append((rel, lineno, key))
    if not reads:
        return 0

    existing_config_nodes = {
        str(r[1]): str(r[0])
        for r in store.conn.execute("SELECT id_nut, ten_day_du FROM nut WHERE loai_nut = 'config_key'")
    }
    needed_keys = sorted({key for _, _, key in reads})
    new_nodes: list[Node] = []
    new_edges: list[Edge] = []
    vpath: str | None = None

    for key in needed_keys:
        if key in existing_config_nodes:
            continue
        src_rel, lineno = defined[key]
        if store.file_record(src_rel) is not None:
            owner_file = src_rel
        else:
            if vpath is None:
                vpath = _ensure_virtual_config_file(store, needed_keys)
            owner_file = vpath
        kid = node_id(owner_file, key, NodeKind.CONFIG_KEY)
        existing_config_nodes[key] = kid
        if store.get_node(kid) is None:
            new_nodes.append(
                Node(
                    id=kid,
                    kind=NodeKind.CONFIG_KEY,
                    label=key[:255],
                    qualified_name=key,
                    file=owner_file,
                    line_start=lineno,
                    line_end=lineno,
                    origin=Origin.AST,
                    id_graphify=compute_id_graphify(owner_file, key, NodeKind.CONFIG_KEY),
                )
            )
            new_edges.append(Edge(source=file_node_id(owner_file), target=kid, type=EdgeType.DEFINES, origin=Origin.AST))

    if new_nodes:
        store.add_nodes(new_nodes)

    for rel, lineno, key in reads:
        src_id, ev_line = _node_for_line(store, rel, lineno)
        target_id = existing_config_nodes.get(key)
        if src_id is None or target_id is None or src_id == target_id:
            continue
        new_edges.append(
            Edge(
                source=src_id,
                target=target_id,
                type=EdgeType.REFERENCES,
                subtype="config.key_read",
                confidence=Confidence.EXTRACTED,
                confidence_score=0.95,
                origin=Origin.RESOLVER,
                line=ev_line,
            )
        )
    return store.add_edges(new_edges)


_LINE_COMMENT_PREFIXES = ("//", "#", "--", "*")


def _comment_line(line: str, in_block: bool) -> tuple[bool, bool]:
    """(dòng này là chú thích?, còn ở trong khối `/* ... */` sau dòng này?). Chỉ xét chú thích chiếm cả dòng."""
    stripped = line.strip()
    if in_block:
        return True, "*/" not in stripped
    if stripped.startswith("/*"):
        return True, "*/" not in stripped[2:]
    return stripped.startswith(_LINE_COMMENT_PREFIXES), False


@dataclass(frozen=True)
class _TableLookup:
    """Ánh xạ bảng giữ ranh giới schema: không gộp bảng trùng tên ở hai schema khác nhau."""

    by_full: dict[str, str]
    by_bare: dict[str, set[str]]

    def resolve(self, raw_table: str, schema: str | None = None) -> str | None:
        cleaned = raw_table.strip().lower()
        if not cleaned:
            return None
        if "." in cleaned and schema is None:
            schema, cleaned = cleaned.split(".", 1)
        variants = [cleaned]
        if cleaned.endswith("s") and len(cleaned) > 2:
            variants.append(cleaned[:-1])
        else:
            variants.append(cleaned + "s")
        if schema:
            sc = schema.strip().lower()
            for var in variants:
                hit = self.by_full.get(f"{sc}.{var}")
                if hit:
                    return hit
            return None
        candidates: set[str] = set()
        for var in variants:
            candidates.update(self.by_bare.get(var, ()))
        return next(iter(candidates)) if len(candidates) == 1 else None


def _table_lookup(store: GraphStore) -> _TableLookup:
    """Ánh xạ `{schema.bang: id_nut}` và `{ten_bang: {id_nut...}}`, giữ ranh giới schema."""
    by_full: dict[str, str] = {}
    by_bare: dict[str, set[str]] = {}
    for r in store.conn.execute("SELECT id_nut, nhan, ten_day_du FROM nut WHERE loai_nut = 'table'"):
        nid = str(r[0])
        full_raw = str(r[2]).strip().lower()
        if "." in full_raw:
            sc, tbl = full_raw.rsplit(".", 1)
            by_full.setdefault(f"{sc}.{tbl}", nid)
            if tbl.endswith("s") and len(tbl) > 2:
                by_full.setdefault(f"{sc}.{tbl[:-1]}", nid)
            else:
                by_full.setdefault(f"{sc}.{tbl}s", nid)
        for raw in (str(r[1]), full_raw.rsplit(".", 1)[-1]):
            low = raw.strip().lower()
            if not low:
                continue
            by_bare.setdefault(low, set()).add(nid)
            if low.endswith("s") and len(low) > 2:
                by_bare.setdefault(low[:-1], set()).add(nid)
            else:
                by_bare.setdefault(low + "s", set()).add(nid)
    return _TableLookup(by_full=by_full, by_bare=by_bare)


def _extract_entity_match(pat_idx: int, m: re.Match[str], line: str, file_schema: str | None) -> tuple[str, str | None]:
    if pat_idx == 1:  # schema trước, name sau
        return m.group(2), m.group(1)
    tname = m.group(1) or (m.group(2) if m.lastindex and m.lastindex >= 2 else "") or ""
    schema: str | None = None
    if pat_idx in (0, 4, 5) and m.lastindex and m.lastindex >= 2:
        schema = m.group(2)
    if schema is None:
        m_sc = _ORM_SCHEMA_OPTION_RE.search(line)
        if m_sc:
            schema = m_sc.group(1)
        elif pat_idx == 3:
            schema = file_schema
    return tname, schema


def _link_orm_tables(store: GraphStore, root: Path, code_files: list[str]) -> int:
    tables = _table_lookup(store)
    if not tables.by_bare:
        return 0
    edges: list[Edge] = []
    for rel in code_files:
        text = _read_text(root / rel)
        if not text:
            continue
        m_py_schema = _PY_TABLE_ARGS_SCHEMA_RE.search(text)
        file_schema = m_py_schema.group(1) if m_py_schema else None
        in_block = False
        for lineno, line in enumerate(text.splitlines(), start=1):
            # Bỏ dòng chú thích: văn xuôi như `// update order status` khớp nhầm mẫu SQL `UPDATE <bảng>`.
            skip, in_block = _comment_line(line, in_block)
            if skip:
                continue
            for pat_idx, pat in enumerate(_ORM_ENTITY_PATTERNS):
                for m in pat.finditer(line):
                    tname, schema = _extract_entity_match(pat_idx, m, line, file_schema)
                    target_id = tables.resolve(tname, schema=schema)
                    if not target_id:
                        continue
                    src_id, ev_line = _node_for_line(store, rel, lineno, prefer_class=True)
                    if src_id and src_id != target_id:
                        edges.append(
                            Edge(
                                source=src_id,
                                target=target_id,
                                type=EdgeType.USES_TYPE,
                                subtype="orm.entity_table",
                                confidence=Confidence.EXTRACTED,
                                confidence_score=0.95,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )
            if not _DYNAMIC_SQL_LINE_RE.search(line) and not _IMPORT_LINE_RE.match(line) and _SQL_VERB_GUARD_RE.search(line):
                for m in _ORM_SQL_QUERY_RE.finditer(line):
                    tname = m.group("table")
                    if tname.lower() in _SQL_KEYWORDS:
                        continue
                    target_id = tables.resolve(tname, schema=m.group("schema"))
                    if not target_id:
                        continue
                    src_id, ev_line = _node_for_line(store, rel, lineno)
                    if src_id and src_id != target_id:
                        edges.append(
                            Edge(
                                source=src_id,
                                target=target_id,
                                type=EdgeType.REFERENCES,
                                subtype="orm.query_table",
                                confidence=Confidence.INFERRED,
                                confidence_score=0.85,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )
            for pat in _ORM_QUERY_PATTERNS:
                for m in pat.finditer(line):
                    tname = m.group(1)
                    if tname.lower() in _SQL_KEYWORDS:
                        continue
                    target_id = tables.resolve(tname)
                    if not target_id:
                        continue
                    src_id, ev_line = _node_for_line(store, rel, lineno)
                    if src_id and src_id != target_id:
                        edges.append(
                            Edge(
                                source=src_id,
                                target=target_id,
                                type=EdgeType.REFERENCES,
                                subtype="orm.query_table",
                                confidence=Confidence.INFERRED,
                                confidence_score=0.85,
                                origin=Origin.RESOLVER,
                                line=ev_line,
                            )
                        )
    return store.add_edges(edges)


def link_config_and_orm(
    store: GraphStore,
    root: Path,
    rel_paths: Iterable[str] | None = None,
) -> int:
    """Chạy đồng thời liên kết Config keys → readers và SQL/Prisma/ORM tables → Entity/Repository."""
    root = Path(root).resolve()
    if rel_paths is not None:
        code_files = sorted({p for p in rel_paths if "://" not in p and p != "<external>"})
    else:
        code_files = [
            str(r[0])
            for r in store.conn.execute(
                "SELECT duong_dan_tuong_doi FROM tep"
                " WHERE ngon_ngu NOT IN ('sql', 'prisma', 'markdown', 'text', 'pdf', 'docx', 'xlsx', 'media', 'image', 'config')"
                " ORDER BY duong_dan_tuong_doi"
            )
            if "://" not in str(r[0]) and str(r[0]) != "<external>"
        ]
    if not code_files:
        return 0
    return _link_config_keys(store, root, code_files) + _link_orm_tables(store, root, code_files)
