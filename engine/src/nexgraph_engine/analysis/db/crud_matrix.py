"""Ma trận CRUD: hàm/lớp/tệp nào đọc hay ghi bảng nào, với chữ cái C/R/U/D và dòng bằng chứng.

Nguồn là các cạnh `REFERENCES` do `indexing/db/code_links.py` tạo (`reads_table` / `writes_table`). Engine chỉ lưu "đọc" hay
"ghi", nên chữ cái C/U/D được tính **lúc truy vấn** từ chính dòng bằng chứng, bằng đúng bảng tên thao tác của bộ quét
(`classify_write_ops`): không đổi schema SQLite và không thêm công cụ MCP.

Quy ước:
- Ô "đọc" là `R`. Ô "ghi" là `C`/`U`/`D` khi dòng mã nói rõ thao tác; không nhận ra thì ghi `W` (ghi chung) thay vì đoán.
- Ma trận phản ánh đúng mã, không đoán ý định: xoá mềm bằng `updateMany` là `U`, không phải `D`.
- Cạnh `migrates_table` (DDL) và `orm_model` (khai báo model) không phải thao tác dữ liệu nên không vào ma trận.
- Mã kiểm thử bị bỏ qua (chỉ đếm ở `stats.test_refs_skipped`): ma trận nói về mã chạy thật.
- Tệp bị `SourcePolicy` chặn không vào hàng nào; bảng bị chặn không vào cột nào (lọc ngay từ `_filter_snapshot`).
- Đọc tệp để lấy dòng bằng chứng đi qua `read_contained_text` (chặn symlink và đường dẫn ra ngoài gốc dự án).
- G026 E04: bổ sung `operation_source` (`sql`/`orm`/`prisma`/`raw_dynamic`/`unknown`), ranh giới `schema` (không gộp
  bảng trùng tên giữa các schema và báo `schema_ambiguous` khi chưa chỉ định schema), biên `transaction`, cột `column`,
  cảnh báo `ddl_warnings` cho DDL hỏng một phần, và đếm SQL động chưa phân giải (`unresolved_dynamic_count`) thay vì bịa đọc/ghi.
- Hàng có thể gộp theo `function` (từng hàm/lớp), `file` (mặc định, như bài tập CRUD matrix kinh điển) hoặc `block` (khối kiến trúc);
  gộp bằng cách hợp các thao tác của mọi hàm trong nhóm. Chỉ có một chỗ gộp này (dùng chung cho giao diện và xuất CSV).
"""
from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.storage.store.db_store import DbStore, DbTableRecord
from nexgraph_engine.storage.store.graph_store import GraphStore

from .service import _filter_snapshot

MAX_ROWS = 3000
MAX_REFS_PER_CELL = 12
_MAX_FILE_BYTES = 1_000_000
_MAX_DDL_BYTES = 2_000_000
_OP_ORDER = "CRUDW"
# Dưới ngưỡng này, liên kết chỉ khớp theo tên (không neo vào ORM/SQL) nên chắc chắn thấp: màn hình và CSV đều đánh dấu `~`.
WEAK_SCORE = 0.8
CrudGroup = Literal["file", "block", "function"]
OperationSource = Literal["sql", "orm", "prisma", "raw_dynamic", "unknown"]

_COMMENT_PREFIXES = ("//", "#", "--", "/*", "*")
_NON_SCHEMA_PREFIXES = frozenset({
    "this", "self", "super", "prisma", "tx", "trx", "db", "database", "conn", "connection",
    "repo", "repository", "ctx", "context", "session", "orm", "sequelize", "knex", "manager",
    "datasource", "store", "em", "entitymanager", "client", "delegate", "models", "model",
})
_CODE_SCAN_EXTS = frozenset({
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".cs", ".dart", ".go", ".java", ".kt", ".kts", ".rb", ".php", ".swift", ".rs",
})

_DYNAMIC_SQL_PATTERNS = (
    re.compile(r"`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b[^`]*\$\{", re.IGNORECASE),
    re.compile(r"""\bf(['"])[^\n]*\b(?:SELECT|INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b[^\n]*\{""", re.IGNORECASE),
    re.compile(r"""(['"])[^\n'"]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^\n'"]*\1\s*(?:\+|\.format\s*\(|%\s*(?:[A-Za-z_(\[]))""", re.IGNORECASE),
    re.compile(r"\$(?:queryRawUnsafe|executeRawUnsafe)\s*\("),
    re.compile(r"\.(?:query|execute|rawQuery)\s*\(\s*[A-Za-z_$][\w$]*\s*(?:\)|,|\+)"),
)
_PRISMA_SOURCE_RE = re.compile(
    r"\b(?:prisma|prismaService|tx)\s*\.\s*(?:\$[A-Za-z_]\w*|[A-Za-z_]\w*\s*\.\s*"
    r"(?:findMany|findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|create|createMany|createManyAndReturn|"
    r"update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy))\b"
    r"|\.(?:findMany|findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|createMany|createManyAndReturn|"
    r"updateMany|deleteMany)\s*\("
)
_STATIC_SQL_RE = re.compile(
    r"\b(?:SELECT\b.+?\bFROM|INSERT\s+INTO|UPDATE\s+[`\"\[\w.]+\s+SET\b|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|"
    r"CREATE\s+(?:TABLE|VIEW|INDEX)|ALTER\s+TABLE|DROP\s+TABLE)\b",
    re.IGNORECASE | re.DOTALL,
)
_ORM_SOURCE_RE = re.compile(
    r"\b(?:objects\.(?:filter|get|all|create|bulk_create|bulk_update)|session\.query|"
    r"SaveChanges|AddAsync|RemoveRange|FirstOrDefault|ToList|AsNoTracking|createQueryBuilder|"
    r"diesel::|DB::table|Schema::|FetchDescriptor|NSFetchRequest)\b"
    r"|[A-Za-z_]\w*(?:Repository|Repo|Dao|DAO)\s*\.\s*\w+\s*\("
    r"|\.(?:save|insert|remove|destroy|findOne|findById|findAll|findAndCount|where)\s*\(",
)

_TX_BRACE_START_RE = re.compile(
    r"(?:\$transaction|\.transaction|startTransaction|BeginTransaction(?:Async)?|TransactionScope)\s*\("
)
_TX_PY_START_RE = re.compile(r"^(\s*)(?:async\s+)?with\s+.*\b(?:begin|atomic|transaction)\b.*:\s*(?:#.*)?$")
_TX_SQL_START_RE = re.compile(r"^\s*(?:BEGIN(?:\s+TRANSACTION)?|START\s+TRANSACTION)\b", re.IGNORECASE)
_TX_SQL_END_RE = re.compile(r"^\s*(?:COMMIT|ROLLBACK)(?:\s+TRANSACTION)?\b", re.IGNORECASE)
_UNIT_OF_WORK_RE = re.compile(r"\bunitOfWork\b|\bUnitOfWork\b", re.IGNORECASE)
_SESSION_TX_RE = re.compile(r"\bsession\.begin\b|\bqueryRunner\.startTransaction\b", re.IGNORECASE)

_SQL_EXPLICIT_SCHEMA_RE = re.compile(
    r"\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+"
    r"""[`"\[]?(?P<schema>[A-Za-z_][\w$]*)[`"\]]?\s*\.\s*[`"\[]?(?P<table>[A-Za-z_][\w$]*)[`"\]]?""",
    re.IGNORECASE,
)
_QUOTED_SCHEMA_RE = re.compile(
    r"""(?:["`](?P<schema>[A-Za-z_][\w$]*)["`]\s*\.\s*["`](?P<table>[A-Za-z_][\w$]*)["`]|"""
    r"""\[(?P<bschema>[A-Za-z_][\w$]*)\]\s*\.\s*\[(?P<btable>[A-Za-z_][\w$]*)\])"""
)
_ORM_SCHEMA_OPT_RE = re.compile(r"""\bschema\s*[:=]\s*['"]([A-Za-z_][\w$]*)['"]""")

_SQL_UPDATE_SET_RE = re.compile(r"\bSET\s+(?P<body>.+?)(?:\bWHERE\b|\bRETURNING\b|$)", re.IGNORECASE | re.DOTALL)
_SQL_INSERT_COLS_RE = re.compile(r"\bINSERT\s+INTO\s+[^\s(]+\s*\((?P<cols>[^)]+)\)", re.IGNORECASE)
_SQL_SELECT_COLS_RE = re.compile(r"\bSELECT\s+(?:DISTINCT\s+)?(?P<cols>.+?)\s+\bFROM\b", re.IGNORECASE | re.DOTALL)
_SQL_WHERE_RE = re.compile(r"\bWHERE\s+(?P<body>.+?)(?:\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b|$)", re.IGNORECASE | re.DOTALL)
_ORM_DATA_BLOCK_RE = re.compile(r"\b(?:data|set)\s*:\s*\{(?P<body>[^{}]{1,400})\}", re.DOTALL)
_ORM_WHERE_BLOCK_RE = re.compile(r"\bwhere\s*:\s*\{(?P<body>[^{}]{1,400})\}", re.DOTALL)
_IDENT_TOKEN_RE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\b")
_OBJ_KEY_RE = re.compile(r"""(?:^|[{,\s])['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:""")


@dataclass(frozen=True)
class TransactionBoundary:
    id: str
    kind: str
    file: str
    line_start: int
    line_end: int | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "file": self.file,
            "line_start": self.line_start,
            "line_end": self.line_end,
        }


class _LineReader:
    """Đọc từng tệp một lần; tệp không đọc được (symlink, quá lớn, đã xoá) trả `None` để ô ghi rơi về `W`."""

    def __init__(self, root: Path) -> None:
        self._root = root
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
        if not rel_path or not lineno or lineno < 1:
            return None
        lines = self.lines(rel_path)
        if lines is None or lineno > len(lines):
            return None
        line = lines[lineno - 1]
        if lineno > 1 and line.lstrip().startswith("."):
            # Chỉ nối receiver cuối dòng trước để không lấy cả thao tác khác trên dòng đó.
            receiver = re.search(r"([A-Za-z_$][\w$]*)\s*$", lines[lineno - 2])
            if receiver:
                return receiver[1] + line
        return line

    def snippet(self, rel_path: str | None, lineno: int | None, *, window: int = 6) -> str | None:
        """Lấy cụm dòng quanh một lời gọi/SQL (tối đa `window` dòng, dừng ở `;` hoặc hết lời gọi)."""
        if not rel_path or not lineno or lineno < 1:
            return None
        lines = self.lines(rel_path)
        if lines is None or lineno > len(lines):
            return None
        first = self.line(rel_path, lineno)
        if first is None:
            return None
        parts = [first]
        depth = first.count("(") - first.count(")") + first.count("{") - first.count("}")
        if ";" in first or depth <= 0:
            return first
        limit = min(len(lines), lineno + window - 1)
        for idx in range(lineno + 1, limit + 1):
            nxt = lines[idx - 1]
            parts.append(nxt)
            depth += nxt.count("(") - nxt.count(")") + nxt.count("{") - nxt.count("}")
            if ";" in nxt or depth <= 0:
                break
        return "\n".join(parts)


def is_dynamic_sql_line(line_text: str | None) -> bool:
    if not line_text:
        return False
    stripped = line_text.strip()
    if not stripped or stripped.startswith(_COMMENT_PREFIXES):
        return False
    return any(pat.search(line_text) for pat in _DYNAMIC_SQL_PATTERNS)


def classify_operation_source(
    line_text: str | None,
    *,
    edge_score: float = 1.0,
    subtype: str = "reads_table",
) -> OperationSource:
    """Phân loại nguồn gốc thao tác dữ liệu: `sql` | `orm` | `prisma` | `raw_dynamic` | `unknown`."""
    if not line_text or not line_text.strip():
        return "unknown"
    if is_dynamic_sql_line(line_text):
        return "raw_dynamic"
    if _PRISMA_SOURCE_RE.search(line_text) or edge_score == 0.6:
        return "prisma"
    if subtype == "migrates_table":
        return "sql" if _STATIC_SQL_RE.search(line_text) else "orm"
    if _STATIC_SQL_RE.search(line_text):
        return "sql"
    if _ORM_SOURCE_RE.search(line_text):
        return "orm"
    if edge_score <= 0.5:
        return "unknown"
    return "orm" if "." in line_text else "unknown"


def explicit_schema_for_table(text: str | None, table_name: str) -> str | None:
    """Trả tên schema nếu đoạn mã chỉ định rõ `<schema>.<table_name>`; None nếu không nêu hoặc mơ hồ."""
    if not text or not table_name:
        return None
    target = table_name.lower()
    schemas: set[str] = set()
    for m in _SQL_EXPLICIT_SCHEMA_RE.finditer(text):
        if m.group("table").lower() == target:
            sc = m.group("schema")
            if sc.lower() not in _NON_SCHEMA_PREFIXES:
                schemas.add(sc)
    for m in _QUOTED_SCHEMA_RE.finditer(text):
        sc = m.group("schema") or m.group("bschema")
        tbl = m.group("table") or m.group("btable")
        if sc and tbl and tbl.lower() == target and sc.lower() not in _NON_SCHEMA_PREFIXES:
            schemas.add(sc)
    for m in _ORM_SCHEMA_OPT_RE.finditer(text):
        schemas.add(m.group(1))
    return next(iter(schemas)) if len(schemas) == 1 else None


def extract_columns_for_table(
    text: str | None,
    table: DbTableRecord,
    *,
    ops: tuple[str, ...] = (),
) -> list[str]:
    """Trích các cột của `table` xuất hiện trong câu lệnh SQL/ORM (theo thứ tự ưu tiên đọc/ghi)."""
    if not text or not table.columns:
        return []
    known = {c.name.lower(): c.name for c in table.columns}
    ordered: list[str] = []

    def _add(raw: str) -> None:
        canonical = known.get(raw.lower())
        if canonical and canonical not in ordered:
            ordered.append(canonical)

    is_write = any(op in ("C", "U", "D") for op in ops)
    if is_write:
        for m in _SQL_UPDATE_SET_RE.finditer(text):
            for lhs in re.findall(r"""[`"\[]?([A-Za-z_][A-Za-z0-9_]*)[`"\]]?\s*=""", m.group("body")):
                _add(lhs)
        for m in _SQL_INSERT_COLS_RE.finditer(text):
            for tok in _IDENT_TOKEN_RE.findall(m.group("cols")):
                _add(tok)
        for m in _ORM_DATA_BLOCK_RE.finditer(text):
            for key in _OBJ_KEY_RE.findall(m.group("body")):
                _add(key)
    else:
        for m in _SQL_SELECT_COLS_RE.finditer(text):
            for tok in _IDENT_TOKEN_RE.findall(m.group("cols")):
                _add(tok)

    for m in _ORM_WHERE_BLOCK_RE.finditer(text):
        for key in _OBJ_KEY_RE.findall(m.group("body")):
            _add(key)
    for m in _SQL_WHERE_RE.finditer(text):
        for tok in _IDENT_TOKEN_RE.findall(m.group("body")):
            _add(tok)
    if not ordered:
        for key in _OBJ_KEY_RE.findall(text):
            if key.lower() not in ("where", "data", "set", "select", "order", "orderby", "include"):
                _add(key)
    return ordered


def _tx_kind(line_text: str) -> str:
    if _UNIT_OF_WORK_RE.search(line_text):
        return "unit_of_work"
    if _SESSION_TX_RE.search(line_text):
        return "session"
    return "transaction"


def detect_transactions_in_lines(rel_path: str, lines: list[str]) -> list[TransactionBoundary]:
    """Tìm các khối giao dịch (`$transaction`, `.transaction`, `with ...begin()`, `BEGIN...COMMIT`) trong 1 tệp."""
    boundaries: list[TransactionBoundary] = []
    n = len(lines)
    i = 0
    while i < n:
        line_text = lines[i]
        stripped = line_text.strip()
        if not stripped or stripped.startswith(_COMMENT_PREFIXES):
            i += 1
            continue
        lineno = i + 1
        m_py = _TX_PY_START_RE.match(line_text)
        if m_py:
            base_indent = len(m_py.group(1))
            end_line = lineno
            for j in range(i + 1, n):
                s = lines[j].strip()
                if not s or s.startswith("#"):
                    continue
                indent = len(lines[j]) - len(lines[j].lstrip())
                if indent <= base_indent:
                    break
                end_line = j + 1
            boundaries.append(TransactionBoundary(
                id=f"tx:{rel_path}:{lineno}",
                kind=_tx_kind(line_text),
                file=rel_path,
                line_start=lineno,
                line_end=end_line,
            ))
            i += 1
            continue

        if _TX_BRACE_START_RE.search(line_text):
            start_pos = line_text.find("(")
            tail = line_text[start_pos:] if start_pos >= 0 else line_text
            depth = tail.count("(") - tail.count(")") + tail.count("{") - tail.count("}")
            end_line = lineno
            if depth > 0:
                for j in range(i + 1, n):
                    nxt = lines[j]
                    depth += nxt.count("(") - nxt.count(")") + nxt.count("{") - nxt.count("}")
                    end_line = j + 1
                    if depth <= 0:
                        break
            boundaries.append(TransactionBoundary(
                id=f"tx:{rel_path}:{lineno}",
                kind=_tx_kind(line_text),
                file=rel_path,
                line_start=lineno,
                line_end=end_line,
            ))
            i += 1
            continue

        if _TX_SQL_START_RE.match(line_text):
            end_line_sql: int | None = None
            for j in range(i + 1, n):
                if _TX_SQL_END_RE.match(lines[j]):
                    end_line_sql = j + 1
                    break
            boundaries.append(TransactionBoundary(
                id=f"tx:{rel_path}:{lineno}",
                kind="transaction",
                file=rel_path,
                line_start=lineno,
                line_end=end_line_sql,
            ))
        i += 1
    return boundaries


class TransactionIndex:
    """Bộ nhớ đệm ranh giới transaction theo tệp để gắn vào `DbCrudRef` và `DbAccessFlowSummary`."""

    def __init__(self, reader: _LineReader) -> None:
        self._reader = reader
        self._by_file: dict[str, list[TransactionBoundary]] = {}

    def boundaries_for_file(self, rel_path: str | None) -> list[TransactionBoundary]:
        if not rel_path:
            return []
        if rel_path not in self._by_file:
            lines = self._reader.lines(rel_path)
            self._by_file[rel_path] = detect_transactions_in_lines(rel_path, lines) if lines else []
        return self._by_file[rel_path]

    def find(self, rel_path: str | None, lineno: int | None) -> TransactionBoundary | None:
        if not rel_path or not lineno or lineno < 1:
            return None
        matches = [
            b
            for b in self.boundaries_for_file(rel_path)
            if b.line_start <= lineno <= (b.line_end if b.line_end is not None else lineno)
        ]
        if not matches:
            return None
        # Nếu lồng nhau, chọn khối hẹp nhất bao trọn dòng.
        matches.sort(key=lambda b: ((b.line_end or 10**9) - b.line_start, -b.line_start))
        return matches[0]


@lru_cache(maxsize=1)
def _lazy_sql_parser():
    try:
        from tree_sitter import Language, Parser
        import tree_sitter_sql

        return Parser(Language(tree_sitter_sql.language()))
    except (ImportError, OSError):
        return None


_VALID_DDL_PREFIX_RE = re.compile(
    r"^\s*(?:"
    r"CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?"
    r"(?:UNIQUE\s+)?(?:MATERIALIZED\s+)?(?:FOREIGN\s+)?"
    r"(?:TABLE|VIEW|INDEX|TYPE|SCHEMA|EXTENSION|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|POLICY|RULE|DOMAIN|COLLATION|AGGREGATE|PUBLICATION|SUBSCRIPTION|EVENT\s+TRIGGER)\b"
    r"|ALTER\s+(?:TABLE|TYPE|VIEW|MATERIALIZED\s+VIEW|INDEX|SCHEMA|SEQUENCE|DATABASE|ROLE|USER|POLICY|FUNCTION|TRIGGER|DEFAULT\s+PRIVILEGES)\b"
    r"|DROP\s+(?:TABLE|TYPE|VIEW|MATERIALIZED\s+VIEW|INDEX|SCHEMA|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|POLICY|EXTENSION|RULE|DOMAIN)\b"
    r"|COMMENT\s+ON\s+(?:TABLE|COLUMN|INDEX|TYPE|SCHEMA|EXTENSION|FUNCTION|TRIGGER|POLICY|VIEW|MATERIALIZED\s+VIEW)\b"
    r"|REFRESH\s+MATERIALIZED\s+VIEW\b"
    r"|BEGIN\b|COMMIT\b|END\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b|SET\b|RESET\b|SHOW\b|PRAGMA\b"
    r"|INSERT\b|UPDATE\b|DELETE\b|SELECT\b|WITH\b|VALUES\b|TRUNCATE\b|COPY\b|DO\b|GRANT\b|REVOKE\b"
    r"|VACUUM\b|ANALYZE\b|REINDEX\b|CLUSTER\b|LOCK\b|EXPLAIN\b|ATTACH\b|DETACH\b|LISTEN\b|NOTIFY\b"
    r")",
    re.IGNORECASE,
)

# Cú pháp PostgreSQL / SQLite hợp lệ nhưng `tree-sitter-sql` phiên bản cũ thường gắn nhầm `ERROR`.
_PG_SQLITE_BENIGN_LINE_RE = re.compile(
    r"\b(?:"
    r"DO\s+\$|LANGUAGE\s+plpgsql|ENABLE\s+ROW\s+LEVEL\s+SECURITY|FORCE\s+ROW\s+LEVEL\s+SECURITY"
    r"|CREATE\s+(?:OR\s+REPLACE\s+)?(?:POLICY|EXTENSION|FUNCTION|TRIGGER|RULE|DOMAIN|PUBLICATION)"
    r"|EXECUTE\s+(?:FUNCTION|PROCEDURE)|GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS"
    r"|ON\s+CONFLICT|USING\s+(?:gin|gist|btree|hash|brin|spgist)\b|CONCURRENTLY\b"
    r"|EXCLUDE\s+USING|PARTITION\s+BY|WITHOUT\s+ROWID|WITHOUT\s+OIDS|AUTOINCREMENT\b"
    r"|IF\s+NOT\s+EXISTS|IF\s+EXISTS|RETURNING\b|TIMESTAMPTZ\b|JSONB\b|UUID\b|SERIAL\b|BIGSERIAL\b"
    r")|\$\$",
    re.IGNORECASE,
)


def _strip_comments_keep_lines(sql: str) -> str:
    out: list[str] = []
    i, n = 0, len(sql)
    while i < n:
        ch = sql[i]
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            while i < n and sql[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            out.append("  ")
            i += 2
            while i < n:
                if sql[i] == "*" and i + 1 < n and sql[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if sql[i] == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _scan_sql_file_warnings(rel_path: str, text: str, *, partial_recovered: bool) -> list[dict[str, Any]]:
    warnings: list[dict[str, Any]] = []
    seen_lines: set[int | None] = set()
    parser = _lazy_sql_parser()
    raw_lines = text.splitlines()
    if parser is not None:
        try:
            tree = parser.parse(text.encode("utf-8", errors="replace"))
            if tree.root_node.has_error:
                stack = [tree.root_node]
                while stack:
                    node = stack.pop()
                    if node.type == "ERROR" or node.is_missing:
                        line = int(node.start_point[0]) + 1
                        if line not in seen_lines:
                            raw_line = raw_lines[line - 1] if 0 < line <= len(raw_lines) else ""
                            ctx_window = "\n".join(raw_lines[max(0, line - 3) : min(len(raw_lines), line + 2)])
                            balanced = raw_line.count("(") == raw_line.count(")")
                            if balanced and _PG_SQLITE_BENIGN_LINE_RE.search(ctx_window):
                                continue
                            seen_lines.add(line)
                            snippet = " ".join(raw_line.strip().split())[:100]
                            warnings.append({
                                "file": rel_path,
                                "line": line,
                                "message": f"Cú pháp DDL không hợp lệ gần `{snippet}`" if snippet else "Cú pháp DDL không hợp lệ",
                                "partial_recovered": partial_recovered,
                            })
                        continue
                    for child in reversed(node.children):
                        if child.has_error or child.type == "ERROR" or child.is_missing:
                            stack.append(child)
        except Exception:  # noqa: BLE001
            pass

    if not warnings:
        cleaned = _strip_comments_keep_lines(text)
        line = 1
        stmt_start = 1
        buf: list[str] = []
        for ch in cleaned:
            if not buf and not ch.isspace() and ch != ";":
                stmt_start = line
            if ch == "\n":
                line += 1
            if ch == ";":
                stmt = "".join(buf).strip()
                buf.clear()
                if stmt:
                    bad_parens = stmt.count("(") != stmt.count(")")
                    bad_prefix = not _VALID_DDL_PREFIX_RE.match(stmt)
                    if (bad_parens or bad_prefix) and stmt_start not in seen_lines:
                        seen_lines.add(stmt_start)
                        warnings.append({
                            "file": rel_path,
                            "line": stmt_start,
                            "message": "Lệnh DDL có dấu ngoặc mất cân đối hoặc cú pháp không nhận dạng được",
                            "partial_recovered": partial_recovered,
                        })
            else:
                buf.append(ch)
        tail = "".join(buf).strip()
        if tail and (tail.count("(") != tail.count(")") or not _VALID_DDL_PREFIX_RE.match(tail)) and stmt_start not in seen_lines:
            warnings.append({
                "file": rel_path,
                "line": stmt_start,
                "message": "Lệnh DDL chưa hoàn chỉnh ở cuối tệp",
                "partial_recovered": partial_recovered,
            })

    warnings.sort(key=lambda w: (w["file"], w["line"] or 0))
    return warnings


def collect_ddl_warnings(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> list[dict[str, Any]]:
    """Thu thập cảnh báo DDL hỏng cục bộ (tôn trọng `SourcePolicy`) trong khi vẫn giữ nguyên các bảng hợp lệ xung quanh."""
    sql_rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep"
        " WHERE ngon_ngu = 'sql' OR lower(duong_dan_tuong_doi) LIKE '%.sql'"
        " ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    if not sql_rows:
        return []
    counts_by_file: dict[str, int] = {
        str(r[0]): int(r[1])
        for r in store.conn.execute(
            "SELECT t.duong_dan_tuong_doi, count(*) FROM db_bang b"
            " JOIN tep t ON t.ma_tep = b.ma_tep GROUP BY t.duong_dan_tuong_doi"
        ).fetchall()
    }
    total_tables = sum(counts_by_file.values())
    out: list[dict[str, Any]] = []
    for r in sql_rows:
        rel = str(r[0])
        if keep_file is not None and not keep_file(rel):
            continue
        try:
            _, text = read_contained_text(root, rel, max_bytes=_MAX_DDL_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
            continue
        partial_recovered = counts_by_file.get(rel, 0) > 0 or total_tables > 0
        out.extend(_scan_sql_file_warnings(rel, text, partial_recovered=partial_recovered))
    return out


def _scan_unresolved_dynamic_sql(
    store: GraphStore,
    reader: _LineReader,
    resolved_lines: set[tuple[str, int]],
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[int, list[dict[str, Any]]]:
    """Đếm và gom vị trí các điểm SQL động chưa phân giải được bảng đích (không bịa thao tác đọc/ghi)."""
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi, la_kiem_thu FROM tep"
        " WHERE ngon_ngu NOT IN ('sql', 'prisma', 'markdown', 'text', 'pdf', 'docx', 'xlsx', 'media', 'image', 'config')"
        " ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    count = 0
    items: list[dict[str, Any]] = []
    for r in rows:
        rel = str(r["duong_dan_tuong_doi"])
        if bool(r["la_kiem_thu"]) or "://" in rel or rel == "<external>":
            continue
        if not any(rel.lower().endswith(ext) for ext in _CODE_SCAN_EXTS):
            continue
        if keep_file is not None and not keep_file(rel):
            continue
        lines = reader.lines(rel)
        if not lines:
            continue
        for lineno, line_text in enumerate(lines, 1):
            if (rel, lineno) in resolved_lines:
                continue
            if len(line_text) > 2000:
                continue
            if is_dynamic_sql_line(line_text):
                count += 1
                if len(items) < 100:
                    snippet = line_text.strip()
                    if len(snippet) > 160:
                        snippet = snippet[:157] + "..."
                    items.append({"file": rel, "line": lineno, "snippet": snippet})
    return count, items


def _empty(
    tables: list[dict[str, Any]],
    stats: dict[str, int],
    group: CrudGroup,
    *,
    ddl_warnings: list[dict[str, Any]] | None = None,
    unresolved_dynamic_count: int = 0,
    unresolved_dynamic_queries: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "status": "empty",
        "group": group,
        "tables": tables,
        "rows": [],
        "truncated": False,
        "stats": stats,
    }
    if ddl_warnings:
        out["ddl_warnings"] = ddl_warnings
    if unresolved_dynamic_count:
        out["unresolved_dynamic_count"] = unresolved_dynamic_count
    if unresolved_dynamic_queries:
        out["unresolved_dynamic_queries"] = unresolved_dynamic_queries
    return out


def _merge_cell(into: dict[str, Any], cell: dict[str, Any]) -> None:
    for op in cell["ops"]:
        if op not in into["ops"]:
            into["ops"].append(op)
    if cell["confidence"] != "EXTRACTED":
        into["confidence"] = cell["confidence"]
    into["score"] = min(into["score"], cell["score"])
    into["ref_count"] += cell["ref_count"]
    room = MAX_REFS_PER_CELL - len(into["refs"])
    if room > 0:
        into["refs"].extend(cell["refs"][:room])


def _group_rows(rows: list[dict[str, Any]], group: CrudGroup) -> list[dict[str, Any]]:
    """Gộp hàng cấp hàm thành hàng theo tệp hoặc khối kiến trúc (hợp thao tác, nối dòng bằng chứng)."""
    if group == "function":
        for row in rows:
            row["members"] = 1
        return sorted(rows, key=lambda r: (r["file"] or "", r["line"] or 0, r["label"], r["id"]))
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        if group == "file":
            key = row["file"] or ""
            head = {"id": f"file:{key}", "kind": "file", "label": key, "file": key or None, "block": row["block"]}
        else:
            key = row["block"] or ""
            head = {"id": f"block:{key}", "kind": "block", "label": key, "file": None, "block": row["block"]}
        bucket = buckets.get(head["id"])
        if bucket is None:
            bucket = buckets[head["id"]] = {**head, "line": None, "members": 0, "cells": {}}
        bucket["members"] += 1
        if bucket["block"] is None and row["block"] is not None:
            bucket["block"] = row["block"]
        for table_id, cell in row["cells"].items():
            existing = bucket["cells"].get(table_id)
            if existing is None:
                bucket["cells"][table_id] = {**cell, "ops": list(cell["ops"]), "refs": list(cell["refs"])}
            else:
                _merge_cell(existing, cell)
    return sorted(buckets.values(), key=lambda r: (r["label"] == "", r["label"], r["id"]))


def resolve_schema_match(
    snippet_text: str | None,
    table: DbTableRecord,
    tables_by_name: dict[str, list[DbTableRecord]],
) -> tuple[bool, bool, list[str] | None]:
    """Kiểm tra ranh giới schema: trả `(keep_edge, schema_ambiguous, schema_candidates)`."""
    candidates = tables_by_name.get(table.name.lower(), ())
    if len(candidates) <= 1:
        return True, False, None
    explicit = explicit_schema_for_table(snippet_text, table.name)
    if explicit is not None:
        return (explicit.lower() == table.schema.lower()), False, None
    return True, True, sorted(c.full_name for c in candidates)


def _build_crud_ref(
    reader: _LineReader,
    tx_index: TransactionIndex,
    table: DbTableRecord,
    *,
    rel_file: str | None,
    line_num: int | None,
    ops: tuple[str, ...],
    edge_score: float,
    subtype: str,
    schema_ambiguous: bool,
    schema_candidates: list[str] | None,
    snippet_text: str | None,
    line_text: str | None,
) -> dict[str, Any]:
    op_source = classify_operation_source(snippet_text or line_text, edge_score=edge_score, subtype=subtype)
    cols = extract_columns_for_table(snippet_text, table, ops=ops)
    tx = tx_index.find(rel_file, line_num)
    ref: dict[str, Any] = {
        "file": rel_file,
        "line": line_num,
        "op": "".join(ops),
        "source": op_source,
    }
    if cols:
        ref["column"] = cols[0]
    if schema_ambiguous and schema_candidates:
        ref["schema_ambiguous"] = True
        ref["schema_candidates"] = schema_candidates
    if op_source == "raw_dynamic":
        ref["dynamic_sql"] = True
    if tx is not None:
        ref["transaction"] = tx.to_dict()
    return ref


def _collect_crud_rows(
    edges: list[Any],
    by_node: dict[str, DbTableRecord],
    tables_by_name: dict[str, list[DbTableRecord]],
    reader: _LineReader,
    tx_index: TransactionIndex,
    stats: dict[str, int],
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, dict[str, Any]], set[tuple[str, int]]]:
    resolved_lines: set[tuple[str, int]] = set()
    rows: dict[str, dict[str, Any]] = {}
    for e in edges:
        table = by_node.get(e["dst"])
        if table is None:
            continue
        rel_file = e["file"]
        if keep_file is not None and rel_file is not None and not keep_file(rel_file):
            continue
        if bool(e["is_test"]):
            stats["test_refs_skipped"] += 1
            continue

        line_num = e["line"]
        line_text = reader.line(rel_file, line_num)
        snippet_text = reader.snippet(rel_file, line_num) or line_text
        keep_edge, schema_ambiguous, schema_candidates = resolve_schema_match(snippet_text, table, tables_by_name)
        if not keep_edge:
            continue
        if rel_file and line_num:
            resolved_lines.add((rel_file, int(line_num)))

        edge_score = float(e["score"])
        if e["subtype"] == "reads_table":
            ops: tuple[str, ...] = ("R",)
            stats["reads"] += 1
        else:
            ops = classify_write_ops_for_table(
                line_text or "", table.name, edge_score=edge_score,
            ) or ("W",)
            stats["writes"] += 1
            if ops == ("W",):
                stats["unclassified_writes"] += 1

        row = rows.get(e["src"])
        if row is None:
            row = rows[e["src"]] = {
                "id": e["src"],
                "kind": e["src_kind"],
                "label": e["label"],
                "file": rel_file,
                "line": e["src_line"],
                "block": e["block"],
                "cells": {},
            }
        table_id = f"db:{table.full_name}"
        cell = row["cells"].setdefault(
            table_id,
            {"ops": [], "confidence": e["confidence"], "score": edge_score, "ref_count": 0, "refs": []},
        )
        for op in ops:
            if op not in cell["ops"]:
                cell["ops"].append(op)
        if e["confidence"] != "EXTRACTED":
            cell["confidence"] = e["confidence"]
        cell["score"] = min(cell["score"], edge_score)
        cell["ref_count"] += 1
        if len(cell["refs"]) < MAX_REFS_PER_CELL:
            cell["refs"].append(
                _build_crud_ref(
                    reader, tx_index, table,
                    rel_file=rel_file, line_num=line_num, ops=ops, edge_score=edge_score,
                    subtype=e["subtype"], schema_ambiguous=schema_ambiguous,
                    schema_candidates=schema_candidates, snippet_text=snippet_text, line_text=line_text,
                )
            )
    return rows, resolved_lines


def get_crud_matrix(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    group: CrudGroup = "file",
) -> dict[str, Any]:
    """Trả `DbCrudMatrix`: hàng = tệp/khối/hàm truy cập dữ liệu (theo `group`), cột = bảng, ô = các thao tác kèm `tệp:dòng`."""
    snap = DbStore(store.conn).load_snapshot()
    allowed, _ = _filter_snapshot(snap, keep_file)
    by_node = {t.node_id: t for t in allowed if t.node_id}
    tables_by_name: dict[str, list[DbTableRecord]] = {}
    for t in allowed:
        tables_by_name.setdefault(t.name.lower(), []).append(t)
    tables = [
        {
            "id": f"db:{t.full_name}",
            "label": t.name,
            "full_name": t.full_name,
            "schema": t.schema,
            "kind": t.kind,
            "covered": False,
        }
        for t in allowed
    ]
    stats = {
        "tables": len(tables),
        "tables_covered": 0,
        "rows": 0,
        "cells": 0,
        "reads": 0,
        "writes": 0,
        "unclassified_writes": 0,
        "test_refs_skipped": 0,
    }
    reader = _LineReader(root)
    ddl_warnings = collect_ddl_warnings(store, root, keep_file=keep_file)
    if not by_node:
        unresolved_dyn, unresolved_dyn_queries = _scan_unresolved_dynamic_sql(store, reader, set(), keep_file=keep_file)
        return _empty(
            tables,
            stats,
            group,
            ddl_warnings=ddl_warnings,
            unresolved_dynamic_count=unresolved_dyn,
            unresolved_dynamic_queries=unresolved_dyn_queries,
        )

    edges = store.conn.execute(
        "SELECT ns.id_nut AS src, ns.loai_nut AS src_kind, ns.nhan AS label, ns.dong_bat_dau AS src_line,"
        "       ns.la_kiem_thu AS is_test, k.ten AS block, t.duong_dan_tuong_doi AS file,"
        "       nd.id_nut AS dst, c.loai_con AS subtype, c.dong_bang_chung AS line,"
        "       c.muc_tin_cay AS confidence, c.diem_tin_cay AS score"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        " LEFT JOIN khoi_kien_truc k ON k.ma_khoi = ns.ma_khoi"
        " WHERE c.loai_canh = 'REFERENCES' AND c.loai_con IN ('reads_table', 'writes_table')"
        " ORDER BY t.duong_dan_tuong_doi, ns.dong_bat_dau, ns.nhan, ns.id_nut, c.dong_bang_chung, nd.id_nut"
    ).fetchall()

    tx_index = TransactionIndex(reader)
    rows, resolved_lines = _collect_crud_rows(edges, by_node, tables_by_name, reader, tx_index, stats, keep_file)
    unresolved_dyn, unresolved_dyn_queries = _scan_unresolved_dynamic_sql(store, reader, resolved_lines, keep_file=keep_file)
    if not rows:
        return _empty(
            tables,
            stats,
            group,
            ddl_warnings=ddl_warnings,
            unresolved_dynamic_count=unresolved_dyn,
            unresolved_dynamic_queries=unresolved_dyn_queries,
        )

    for row in rows.values():
        for cell in row["cells"].values():
            cell["ops"].sort(key=_OP_ORDER.index)
    ordered = _group_rows(list(rows.values()), group)
    truncated = len(ordered) > MAX_ROWS
    ordered = ordered[:MAX_ROWS]
    for row in ordered:
        for cell in row["cells"].values():
            cell["ops"].sort(key=_OP_ORDER.index)
            cell["score"] = round(cell["score"], 2)
    covered = {tid for r in ordered for tid in r["cells"]}
    for entry in tables:
        entry["covered"] = entry["id"] in covered
    stats["tables_covered"] = len(covered)
    stats["rows"] = len(ordered)
    stats["cells"] = sum(len(r["cells"]) for r in ordered)
    out: dict[str, Any] = {
        "status": "ready",
        "group": group,
        "tables": tables,
        "rows": ordered,
        "truncated": truncated,
        "stats": stats,
    }
    if ddl_warnings:
        out["ddl_warnings"] = ddl_warnings
    if unresolved_dyn:
        out["unresolved_dynamic_count"] = unresolved_dyn
    if unresolved_dyn_queries:
        out["unresolved_dynamic_queries"] = unresolved_dyn_queries
    return out
