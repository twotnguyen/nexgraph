"""So sánh đoạn luồng dùng chung và điểm phân kỳ (G026 C11).

Quy ước:
- Bước được biểu diễn theo định danh đối tượng chuẩn (`db:<schema>.<bảng>` hoặc `node_id`), thao tác chuẩn
  (`read`, `create`, `update`, `delete`, `write`, `call`) và thứ tự cục bộ — KHÔNG bao giờ ghép hoặc tách theo nhãn hiển thị.
- `shared_subsequences` luôn đánh dấu `inferred_similarity_only = True`; tuyệt đối không ghi cạnh `CALLS` mới vào đồ thị
  chỉ vì hai chuỗi thao tác giống nhau.
- Giữ ranh giới `schema` (không gộp `orders` ở hai schema khác nhau) và tuân thủ `SourcePolicy`.
- Giới hạn `max_steps` và `max_pairs` chống bùng nổ tổ hợp.
- Module nằm trong `analysis.flows`, KHÔNG import `analysis.db` để giữ đồ thị phụ thuộc giữa package 0 chu trình.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.flows.query import _display_label, _owners_by_pk
from nexgraph_engine.analysis.policy import SourcePolicy, protected_source
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.storage.store.db_store import DbStore, DbTableRecord
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_MOTIF_STEPS = 80
MAX_MOTIF_PAIRS = 6400
MAX_SHARED_SUBSEQUENCES = 20
MAX_DIVERGENCES = 20
_MAX_FILE_BYTES = 1_000_000

_OP_NAME_MAP = {
    "C": "create",
    "R": "read",
    "U": "update",
    "D": "delete",
    "W": "write",
}
_STATE_COLUMN_NAMES = frozenset({"status", "state", "trang_thai", "phase", "stage", "workflow_state"})
_STATE_OP_RE = re.compile(
    r"\b(?:status|state|trang_thai|phase|stage|workflow_state)\b"
    r"|\b(?:transition|approve|reject|cancel|complete|setStatus|updateStatus)\b",
    re.IGNORECASE,
)
_UTILITY_PATH_RE = re.compile(r"(?:^|/)(?:utils?|helpers?|common|shared|lib|logging|logger|format(?:ter)?s?)/", re.IGNORECASE)
_UTILITY_LABEL_RE = re.compile(r"^(?:log|format|parse|serialize|normalize|helper|util|debug|trace)[A-Z_]", re.IGNORECASE)
_SQL_SCHEMA_QUAL_RE = re.compile(
    r"\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+"
    r"""[`"\[]?(?P<schema>[A-Za-z_][\w$]*)[`"\]]?\s*\.\s*[`"\[]?(?P<table>[A-Za-z_][\w$]*)[`"\]]?""",
    re.IGNORECASE,
)
_NON_SCHEMA_PREFIXES = frozenset({
    "this", "self", "super", "prisma", "tx", "trx", "db", "database", "conn", "connection",
    "repo", "repository", "ctx", "context", "session", "orm", "sequelize", "knex", "manager",
    "datasource", "store", "em", "entitymanager", "client", "delegate", "models", "model",
})


@dataclass(frozen=True)
class _StepRow:
    order: int
    pk: int
    caller_pk: int | None
    line: int | None


class _SourceSnippetReader:
    def __init__(self, root: Path | None) -> None:
        self._root = root
        self._cache: dict[str, list[str] | None] = {}

    def line(self, rel_path: str | None, lineno: int | None) -> str | None:
        if self._root is None or not rel_path or not lineno or lineno < 1:
            return None
        if rel_path not in self._cache:
            try:
                _, text = read_contained_text(self._root, rel_path, max_bytes=_MAX_FILE_BYTES)
                self._cache[rel_path] = text.splitlines()
            except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
                self._cache[rel_path] = None
        lines = self._cache[rel_path]
        if lines is None or lineno > len(lines):
            return None
        cur = lines[lineno - 1]
        if lineno > 1 and cur.lstrip().startswith("."):
            m = re.search(r"([A-Za-z_$][\w$]*)\s*$", lines[lineno - 2])
            if m:
                return m.group(1) + cur
        return cur

    def snippet(self, rel_path: str | None, lineno: int | None, window: int = 5) -> str | None:
        if self._root is None or not rel_path or not lineno or lineno < 1:
            return None
        first = self.line(rel_path, lineno)
        if first is None:
            return None
        lines = self._cache.get(rel_path)
        if lines is None or ";" in first:
            return first
        parts = [first]
        depth = first.count("(") - first.count(")") + first.count("{") - first.count("}")
        for idx in range(lineno + 1, min(len(lines), lineno + window - 1) + 1):
            nxt = lines[idx - 1]
            parts.append(nxt)
            depth += nxt.count("(") - nxt.count(")") + nxt.count("{") - nxt.count("}")
            if ";" in nxt or depth <= 0:
                break
        return "\n".join(parts)


def _is_utility_step(rel_path: str | None, label: str) -> bool:
    if rel_path and _UTILITY_PATH_RE.search(rel_path):
        return True
    return bool(_UTILITY_LABEL_RE.match(label))


def _explicit_schema_matches(snippet: str | None, table: DbTableRecord, candidate_count: int) -> bool:
    if candidate_count <= 1 or not snippet:
        return True
    target = table.name.lower()
    explicit: set[str] = set()
    for m in _SQL_SCHEMA_QUAL_RE.finditer(snippet):
        if m.group("table").lower() == target:
            sc = m.group("schema")
            if sc.lower() not in _NON_SCHEMA_PREFIXES:
                explicit.add(sc.lower())
    if len(explicit) == 1:
        return table.schema.lower() in explicit
    return True


def _detect_state_column(snippet: str | None, table: DbTableRecord | None) -> str | None:
    if not snippet:
        return None
    if table is not None and table.columns:
        for col in table.columns:
            if col.name.lower() in _STATE_COLUMN_NAMES and re.search(rf"\b{re.escape(col.name)}\b", snippet):
                return col.name
    m = _STATE_OP_RE.search(snippet)
    return m.group(0) if m else None


def _allowed_by_source(source: SourcePolicy | None, rel_file: str | None) -> bool:
    if source is None or rel_file is None or rel_file == EXTERNAL_FILE:
        return True
    return source.allows(rel_file)


def _load_refs_by_pk(
    store: GraphStore,
    visible_pks: list[int],
    *,
    source: SourcePolicy | None,
    reader: _SourceSnippetReader,
    tables_by_node: dict[str, DbTableRecord],
    tables_by_name: dict[str, list[DbTableRecord]],
) -> dict[int, list[dict[str, Any]]]:
    vis_marks = ",".join("?" for _ in visible_pks)
    ref_rows = store.conn.execute(
        f"SELECT c.ma_nut_nguon AS src_pk, nd.id_nut AS dst_id, c.loai_con AS subtype,"
        f"       c.dong_bang_chung AS line, c.diem_tin_cay AS score, ts.duong_dan_tuong_doi AS file"
        f" FROM canh c"
        f" JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        f" JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        f" WHERE c.loai_canh = 'REFERENCES'"
        f"   AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')"
        f"   AND c.ma_nut_nguon IN ({vis_marks})"
        f" ORDER BY c.ma_nut_nguon ASC, COALESCE(c.dong_bang_chung, 0) ASC, nd.id_nut ASC",
        visible_pks,
    ).fetchall()

    refs_by_pk: dict[int, list[dict[str, Any]]] = {}
    for rr in ref_rows:
        table = tables_by_node.get(str(rr["dst_id"]))
        if table is None or not _allowed_by_source(source, rr["file"]):
            continue
        snippet = reader.snippet(rr["file"], rr["line"]) or reader.line(rr["file"], rr["line"])
        if not _explicit_schema_matches(snippet, table, len(tables_by_name.get(table.name.lower(), ()))):
            continue
        refs_by_pk.setdefault(int(rr["src_pk"]), []).append({
            "table": table,
            "subtype": str(rr["subtype"]),
            "line": rr["line"],
            "score": float(rr["score"]),
            "file": rr["file"],
            "snippet": snippet,
            "line_text": reader.line(rr["file"], rr["line"]) or "",
        })
    return refs_by_pk


def _append_db_steps(
    steps: list[dict[str, Any]],
    state_hints: dict[int, str],
    db_refs: list[dict[str, Any]],
    *,
    node_id: str,
    label: str,
    rel_file: str | None,
    default_line: int | None,
    is_util: bool,
    is_test: bool,
) -> None:
    seen_ops: set[tuple[str, str]] = set()
    for ref in db_refs:
        table = ref["table"]
        object_id = f"db:{table.full_name}"
        ops: tuple[str, ...]
        if ref["subtype"] == "reads_table":
            ops = ("R",)
        elif ref["subtype"] == "migrates_table":
            ops = ("W",)
        else:
            ops = classify_write_ops_for_table(ref["line_text"], table.name, edge_score=ref["score"]) or ("W",)
        for letter in ops:
            op = _OP_NAME_MAP.get(letter, "write")
            key = (object_id, op)
            if key in seen_ops:
                continue
            seen_ops.add(key)
            idx = len(steps)
            if op in ("update", "write", "create"):
                st_col = _detect_state_column(ref["snippet"] or ref["line_text"], table)
                if st_col:
                    state_hints[idx] = f"{table.full_name}.{st_col}"
            steps.append({
                "order": idx,
                "node_id": node_id,
                "label": label,
                "object_id": object_id,
                "object_label": table.name,
                "op": op,
                "file": ref["file"] or rel_file,
                "line": ref["line"] or default_line,
                "is_utility": is_util,
                "is_test": is_test,
                "inferred": ref["score"] < 0.8,
            })


def _load_flow_steps(
    store: GraphStore,
    flow_id: int,
    *,
    source: SourcePolicy | None,
    reader: _SourceSnippetReader,
    tables_by_node: dict[str, DbTableRecord],
    tables_by_name: dict[str, list[DbTableRecord]],
    exclude_utilities: bool,
    exclude_tests: bool,
) -> tuple[str, list[dict[str, Any]], dict[int, str]]:
    flow_row = store.conn.execute(
        "SELECT l.ma_luong, l.ma_nut_vao, l.ten, t.duong_dan_tuong_doi AS entry_file"
        " FROM luong l"
        " JOIN nut n ON n.ma_nut = l.ma_nut_vao"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE l.ma_luong = ?",
        (flow_id,),
    ).fetchone()
    if flow_row is None:
        raise ApiError(404, "unknown_flow", f"Không có luồng {flow_id}")
    if not _allowed_by_source(source, flow_row["entry_file"]):
        raise protected_source()

    raw_rows = store.conn.execute(
        "SELECT thu_tu, ma_nut, ma_nut_goi, dong_bang_chung FROM buoc_luong"
        " WHERE ma_luong = ? ORDER BY thu_tu ASC",
        (flow_id,),
    ).fetchall()
    raw_steps = [
        _StepRow(int(r["thu_tu"]), int(r["ma_nut"]), int(r["ma_nut_goi"]) if r["ma_nut_goi"] is not None else None, r["dong_bang_chung"])
        for r in raw_rows
    ]
    if not raw_steps:
        return str(flow_row["ten"]), [], {}

    pks = sorted({s.pk for s in raw_steps})
    marks = ",".join("?" for _ in pks)
    node_rows = store.conn.execute(
        f"SELECT n.ma_nut, n.id_nut, n.nhan, n.loai_nut, n.dong_bat_dau, n.la_kiem_thu, t.duong_dan_tuong_doi AS file"
        f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
        pks,
    ).fetchall()
    node_info = {int(r["ma_nut"]): r for r in node_rows}
    owners = _owners_by_pk(store.conn, pks)

    visible_pks: set[int] = set()
    visible_steps: list[_StepRow] = []
    for s in raw_steps:
        info = node_info.get(s.pk)
        if info is None or not _allowed_by_source(source, info["file"]):
            continue
        if s.caller_pk is not None and s.caller_pk not in visible_pks:
            continue
        visible_pks.add(s.pk)
        visible_steps.append(s)

    if not visible_steps:
        return str(flow_row["ten"]), [], {}

    refs_by_pk = _load_refs_by_pk(
        store, [s.pk for s in visible_steps],
        source=source, reader=reader, tables_by_node=tables_by_node, tables_by_name=tables_by_name,
    )
    has_any_db = any(s.pk in refs_by_pk for s in visible_steps)
    steps: list[dict[str, Any]] = []
    state_hints: dict[int, str] = {}
    for s in visible_steps:
        info = node_info[s.pk]
        rel_file = None if info["file"] == EXTERNAL_FILE else info["file"]
        label = _display_label(str(info["nhan"]), owners.get(s.pk))
        is_test = bool(info["la_kiem_thu"]) or (bool(rel_file) and is_test_path(str(rel_file)))
        is_util = _is_utility_step(rel_file, label)
        if (exclude_tests and is_test) or (exclude_utilities and is_util):
            continue

        db_refs = refs_by_pk.get(s.pk)
        if db_refs:
            _append_db_steps(
                steps, state_hints, db_refs,
                node_id=str(info["id_nut"]), label=label, rel_file=rel_file,
                default_line=info["dong_bat_dau"], is_util=is_util, is_test=is_test,
            )
        elif not has_any_db or s.caller_pk is not None:
            steps.append({
                "order": len(steps),
                "node_id": str(info["id_nut"]),
                "label": label,
                "object_id": str(info["id_nut"]),
                "object_label": label,
                "op": "call",
                "file": rel_file,
                "line": s.line or info["dong_bat_dau"],
                "is_utility": is_util,
                "is_test": is_test,
                "inferred": False,
            })

    return str(flow_row["ten"]), steps, state_hints


def _steps_match(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """So khớp strictly theo định danh đối tượng chuẩn (`object_id`) + thao tác (`op`), KHÔNG theo nhãn hiển thị."""
    obj_a = a.get("object_id")
    obj_b = b.get("object_id")
    if not obj_a or not obj_b:
        return False
    return obj_a == obj_b and a.get("op") == b.get("op")


def _cap_sequences(
    steps_a: list[dict[str, Any]],
    steps_b: list[dict[str, Any]],
    max_steps: int,
    max_pairs: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    truncated = len(steps_a) > max_steps or len(steps_b) > max_steps
    a = steps_a[:max_steps]
    b = steps_b[:max_steps]
    if a and b and len(a) * len(b) > max_pairs:
        truncated = True
        side = max(1, math.isqrt(max_pairs))
        a = a[: min(len(a), side)]
        b_cap = max(1, max_pairs // max(1, len(a)))
        b = b[: min(len(b), b_cap)]
    return a, b, truncated


def _find_contiguous_subsequences(
    steps_a: list[dict[str, Any]],
    steps_b: list[dict[str, Any]],
    state_hints_a: dict[int, str],
    *,
    min_length: int,
) -> tuple[list[dict[str, Any]], bool]:
    la, lb = len(steps_a), len(steps_b)
    if la == 0 or lb == 0:
        return [], False

    dp = [[0] * (lb + 1) for _ in range(la + 1)]
    runs: list[tuple[int, int, int]] = []
    for i in range(1, la + 1):
        for j in range(1, lb + 1):
            if _steps_match(steps_a[i - 1], steps_b[j - 1]):
                val = dp[i - 1][j - 1] + 1
                dp[i][j] = val
                is_maximal = (
                    i == la or j == lb or not _steps_match(steps_a[i], steps_b[j])
                )
                if is_maximal and val >= min_length:
                    runs.append((val, i - val, j - val))

    # Ưu tiên đoạn dài nhất, rồi vị trí sớm nhất; chọn không chồng lấn trên cả hai dãy.
    runs.sort(key=lambda r: (-r[0], r[1], r[2]))
    used_a: set[int] = set()
    used_b: set[int] = set()
    selected: list[tuple[int, int, int]] = []
    truncated = False
    for length, sa, sb in runs:
        ra = range(sa, sa + length)
        rb = range(sb, sb + length)
        if any(idx in used_a for idx in ra) or any(idx in used_b for idx in rb):
            continue
        used_a.update(ra)
        used_b.update(rb)
        selected.append((sa, sb, length))
        if len(selected) >= MAX_SHARED_SUBSEQUENCES:
            if len(runs) > len(selected):
                truncated = True
            break

    selected.sort(key=lambda r: (r[0], r[1]))
    out: list[dict[str, Any]] = []
    for idx, (sa, sb, length) in enumerate(selected, 1):
        shared = [dict(steps_a[k]) for k in range(sa, sa + length)]
        objs = list(dict.fromkeys(str(s["object_id"]) for s in shared if s.get("object_id")))
        states = list(dict.fromkeys(
            state_hints_a[k] for k in range(sa, sa + length) if k in state_hints_a
        ))
        out.append({
            "id": f"motif:{idx}:{sa}-{sa + length - 1}:{sb}-{sb + length - 1}",
            "steps_a_range": [sa, sa + length - 1],
            "steps_b_range": [sb, sb + length - 1],
            "length": length,
            "shared_steps": shared,
            "shared_objects": objs,
            "state_changes": states,
            # C11: luôn True — không suy diễn quan hệ gọi từ độ giống chuỗi.
            "inferred_similarity_only": True,
        })
    return out, truncated


def _divergence_reason(
    step_a: dict[str, Any] | None,
    step_b: dict[str, Any] | None,
    state_a: str | None,
    state_b: str | None,
) -> str:
    if step_a is not None and step_b is None:
        target = step_a.get("object_label") or step_a.get("label") or ""
        op = step_a.get("op")
        if state_a:
            return f"Luồng A tiếp tục thao tác `{op}` (thay đổi trạng thái `{state_a}`) trên `{target}` trong khi luồng B đã kết thúc."
        return f"Luồng A tiếp tục thực hiện `{op}` trên `{target}` trong khi luồng B đã kết thúc."
    if step_b is not None and step_a is None:
        target = step_b.get("object_label") or step_b.get("label") or ""
        op = step_b.get("op")
        if state_b:
            return f"Luồng B tiếp tục thao tác `{op}` (thay đổi trạng thái `{state_b}`) trên `{target}` trong khi luồng A đã kết thúc."
        return f"Luồng B tiếp tục thực hiện `{op}` trên `{target}` trong khi luồng A đã kết thúc."
    assert step_a is not None and step_b is not None
    ta = step_a.get("object_label") or step_a.get("label") or ""
    tb = step_b.get("object_label") or step_b.get("label") or ""
    extra = f" (thay đổi trạng thái `{state_a}`)" if state_a else (f" (thay đổi trạng thái `{state_b}`)" if state_b else "")
    return f"Phân kỳ tại A=`{step_a.get('op')}:{ta}` vs B=`{step_b.get('op')}:{tb}`{extra}."


def _compute_divergences(
    steps_a: list[dict[str, Any]],
    steps_b: list[dict[str, Any]],
    shared: list[dict[str, Any]],
    state_a: dict[int, str],
    state_b: dict[int, str],
) -> list[dict[str, Any]]:
    divergences: list[dict[str, Any]] = []
    if not steps_a and not steps_b:
        return divergences

    if not shared:
        limit = min(max(len(steps_a), len(steps_b)), MAX_DIVERGENCES)
        for idx in range(limit):
            sa = steps_a[idx] if idx < len(steps_a) else None
            sb = steps_b[idx] if idx < len(steps_b) else None
            divergences.append({
                "step_index_a": idx,
                "step_index_b": idx,
                "reason": _divergence_reason(sa, sb, state_a.get(idx), state_b.get(idx)),
                "step_a": sa,
                "step_b": sb,
            })
        return divergences

    # Xác định điểm phân kỳ ngay sau đoạn chung chính (dài nhất, nếu bằng thì sớm nhất).
    primary = max(shared, key=lambda s: (s["length"], -s["steps_a_range"][0], -s["steps_b_range"][0]))
    ia = int(primary["steps_a_range"][1]) + 1
    ib = int(primary["steps_b_range"][1]) + 1
    while (ia < len(steps_a) or ib < len(steps_b)) and len(divergences) < MAX_DIVERGENCES:
        sa = steps_a[ia] if ia < len(steps_a) else None
        sb = steps_b[ib] if ib < len(steps_b) else None
        if sa is not None and sb is not None and _steps_match(sa, sb):
            ia += 1
            ib += 1
            continue
        divergences.append({
            "step_index_a": ia,
            "step_index_b": ib,
            "reason": _divergence_reason(sa, sb, state_a.get(ia), state_b.get(ib)),
            "step_a": sa,
            "step_b": sb,
        })
        if sa is not None:
            ia += 1
        if sb is not None:
            ib += 1
    return divergences


def compare_flow_motifs(
    store: GraphStore,
    flow_a_id: int,
    flow_b_id: int,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    exclude_utilities: bool = False,
    exclude_tests: bool = True,
    max_steps: int = MAX_MOTIF_STEPS,
    max_pairs: int = MAX_MOTIF_PAIRS,
    min_length: int = 1,
) -> dict[str, Any]:
    """So sánh hai luồng (`flow_a_id` vs `flow_b_id`) trả `FlowMotifsComparisonResult`."""
    eff_max_steps = max(1, int(max_steps))
    eff_max_pairs = max(1, int(max_pairs))
    eff_min_len = max(1, int(min_length))

    snap = DbStore(store.conn).load_snapshot()
    allowed_tables = [
        t for t in snap.tables
        if source is None or t.file is None or source.allows(t.file)
    ]
    tables_by_node = {t.node_id: t for t in allowed_tables if t.node_id}
    tables_by_name: dict[str, list[DbTableRecord]] = {}
    for t in allowed_tables:
        tables_by_name.setdefault(t.name.lower(), []).append(t)

    reader = _SourceSnippetReader(root)
    name_a, raw_a, state_a = _load_flow_steps(
        store, flow_a_id, source=source, reader=reader,
        tables_by_node=tables_by_node, tables_by_name=tables_by_name,
        exclude_utilities=exclude_utilities, exclude_tests=exclude_tests,
    )
    name_b, raw_b, state_b = _load_flow_steps(
        store, flow_b_id, source=source, reader=reader,
        tables_by_node=tables_by_node, tables_by_name=tables_by_name,
        exclude_utilities=exclude_utilities, exclude_tests=exclude_tests,
    )

    steps_a, steps_b, cap_truncated = _cap_sequences(raw_a, raw_b, eff_max_steps, eff_max_pairs)
    for idx, step in enumerate(steps_a):
        step["order"] = idx
    for idx, step in enumerate(steps_b):
        step["order"] = idx

    shared, subseq_truncated = _find_contiguous_subsequences(steps_a, steps_b, state_a, min_length=eff_min_len)
    divergences = _compute_divergences(steps_a, steps_b, shared, state_a, state_b)
    return {
        "flow_a_id": flow_a_id,
        "flow_b_id": flow_b_id,
        "flow_a_name": name_a,
        "flow_b_name": name_b,
        "steps_a": steps_a,
        "steps_b": steps_b,
        "shared_subsequences": shared,
        "first_divergence": divergences[0] if divergences else None,
        "divergences": divergences,
        "truncated": cap_truncated or subseq_truncated,
        "limits": {
            "max_steps": eff_max_steps,
            "max_pairs": eff_max_pairs,
        },
    }


def find_shared_motifs_for_flow(
    store: GraphStore,
    flow_id: int,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    candidate_flow_ids: list[int] | None = None,
    exclude_utilities: bool = False,
    exclude_tests: bool = True,
    max_steps: int = MAX_MOTIF_STEPS,
    max_pairs: int = 20,
    min_length: int = 1,
) -> dict[str, Any]:
    """Tìm các luồng có đoạn dùng chung với `flow_id` (giới hạn `max_pairs` cặp để tránh so toàn repo)."""
    eff_pairs = max(1, int(max_pairs))
    if candidate_flow_ids is not None:
        candidates = [int(fid) for fid in candidate_flow_ids if int(fid) != flow_id]
    else:
        rows = store.conn.execute(
            "SELECT DISTINCT l.ma_luong"
            " FROM luong l"
            " JOIN buoc_luong b2 ON b2.ma_luong = l.ma_luong"
            " WHERE l.ma_luong <> ?"
            "   AND ("
            "     b2.ma_nut IN (SELECT ma_nut FROM buoc_luong WHERE ma_luong = ?)"
            "     OR EXISTS ("
            "       SELECT 1 FROM canh c1"
            "       JOIN canh c2 ON c1.ma_nut_dich = c2.ma_nut_dich"
            "       JOIN buoc_luong b1 ON b1.ma_nut = c1.ma_nut_nguon"
            "       WHERE b1.ma_luong = ? AND c2.ma_nut_nguon = b2.ma_nut"
            "         AND c1.loai_canh = 'REFERENCES' AND c2.loai_canh = 'REFERENCES'"
            "     )"
            "   )"
            " ORDER BY l.diem DESC, l.ma_luong ASC LIMIT ?",
            (flow_id, flow_id, flow_id, eff_pairs + 1),
        ).fetchall()
        candidates = [int(r[0]) for r in rows]

    truncated = len(candidates) > eff_pairs
    candidates = candidates[:eff_pairs]
    comparisons: list[dict[str, Any]] = []
    for other_id in candidates:
        try:
            comp = compare_flow_motifs(
                store,
                flow_id,
                other_id,
                root=root,
                source=source,
                exclude_utilities=exclude_utilities,
                exclude_tests=exclude_tests,
                max_steps=max_steps,
                max_pairs=MAX_MOTIF_PAIRS,
                min_length=min_length,
            )
        except ApiError:
            continue
        if comp["shared_subsequences"]:
            comparisons.append(comp)
    comparisons.sort(
        key=lambda c: (
            -max(s["length"] for s in c["shared_subsequences"]),
            c["flow_b_id"],
        )
    )
    return {
        "flow_id": flow_id,
        "comparisons": comparisons,
        "truncated": truncated,
        "limits": {"max_steps": max_steps, "max_pairs": eff_pairs},
    }
