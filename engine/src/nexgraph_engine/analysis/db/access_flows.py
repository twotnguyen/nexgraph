"""Luồng truy cập dữ liệu: từ điểm vào (route, lệnh CLI, sự kiện...) qua các hàm tới bảng, dựng thành sơ đồ tuần tự (Sequence).

Nguồn là hai thứ engine đã có, không đổi schema SQLite v9 và không thêm công cụ MCP:
- `luong` + `buoc_luong`: các luồng gọi hàm từ điểm vào (F11), mỗi bước biết hàm gọi nó và dòng gọi.
- cạnh `REFERENCES` (`reads_table` / `writes_table` / `migrates_table`) do `indexing/db/code_links.py` tạo: hàm nào chạm bảng nào.
Bảng **không** nằm trong luồng gọi hàm; luồng chạm bảng là luồng có ít nhất một bước (hàm) mang cạnh `REFERENCES` tới bảng.

Quy ước (kế hoạch mục 3.2 và 3.4):
- Chỉ giữ luồng chạm ít nhất một bảng; trong mỗi luồng chỉ giữ các bước nằm trên đường từ điểm vào tới một bước chạm bảng, nên
  sơ đồ là "chuỗi gọi dẫn tới dữ liệu", không phải mọi lời gọi của luồng.
- Lifeline = nhóm theo (tệp, lớp chứa) của hàm; mỗi bảng là một lifeline CSDL. Thông điệp theo đúng thứ tự dòng trong thân hàm.
- Ghi: chữ cái C/U/D lấy từ chính dòng bằng chứng (`classify_write_ops`), không nhận ra thì `W`; không đoán ý định.
- Giới hạn chế độ gọn (mặc định): tối đa 5 lifeline và 12 thông điệp; vượt thì gộp các lifeline CSDL, thu gọn chuỗi gọi qua lớp
  bị ẩn thành một mũi tên "N bước", rồi cắt phần cuối và nói rõ còn ẩn bao nhiêu. `full=True` bỏ giới hạn.
- `SourcePolicy`: bước ở tệp bị chặn không hiện, kể cả cả nhánh gọi bên dưới nó; liên kết ở tệp bị chặn hay tới bảng bị chặn mất đi.
  Mã kiểm thử không tính vì luồng không bao giờ đi qua nó (đồ thị luồng bỏ nút kiểm thử). Đọc dòng bằng chứng đi qua `read_contained_text`.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.analysis.flows.query import _display_label, _owners_by_pk
from nexgraph_engine.indexing.db.code_links import classify_write_ops_for_table
from nexgraph_engine.storage.store.db_store import DbStore
from nexgraph_engine.storage.store.graph_store import GraphStore

from .crud_matrix import (
    WEAK_SCORE,
    TransactionBoundary,
    TransactionIndex,
    _LineReader,
    classify_operation_source,
    resolve_schema_match,
)
from .service import _filter_snapshot

MAX_LISTED_FLOWS = 1000
MAX_LIFELINES = 5
MAX_MESSAGES = 12
_OP_ORDER = "CRUDW"
_SUBTYPE_KIND = {"reads_table": "read", "writes_table": "write", "migrates_table": "migrate"}

FLOW_KINDS = ("route", "cli", "event", "main", "root")


@dataclass(frozen=True)
class Access:
    """Một liên kết hàm → bảng đã qua bộ lọc (bảng cho phép, tệp cho phép)."""

    table_id: str
    subtype: str
    file: str | None
    line: int | None
    confidence: str
    score: float


@dataclass(frozen=True)
class Step:
    order: int
    pk: int
    caller_pk: int | None
    line: int | None


@dataclass
class Flow:
    id: int
    entry_pk: int
    name: str
    kind: str
    detail: str | None
    entry_file: str | None
    entry_line: int | None
    block: str | None
    step_count: int
    criticality: float
    truncated: bool
    steps: list[Step] = field(default_factory=list)


@dataclass
class Context:
    tables: dict[str, dict[str, Any]]
    accesses: dict[int, list[Access]]
    flows: list[Flow]
    reader: _LineReader
    blocked: set[int]
    tables_by_name: dict[str, list[Any]] = field(default_factory=dict)
    tx_index: TransactionIndex | None = None


def _table_entry(record: Any) -> dict[str, Any]:
    return {"id": f"db:{record.full_name}", "label": record.name, "full_name": record.full_name, "schema": record.schema, "kind": record.kind}


def _load_accesses(
    conn: sqlite3.Connection,
    by_node: dict[str, Any],
    keep_file: Callable[[str], bool] | None,
    *,
    tables_by_name: dict[str, list[Any]] | None = None,
    reader: _LineReader | None = None,
) -> dict[int, list[Access]]:
    rows = conn.execute(
        "SELECT c.ma_nut_nguon AS src, nd.id_nut AS dst, c.loai_con AS subtype, c.dong_bang_chung AS line,"
        "       c.muc_tin_cay AS confidence, c.diem_tin_cay AS score, t.duong_dan_tuong_doi AS file"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
        " WHERE c.loai_canh = 'REFERENCES' AND c.loai_con IN ('reads_table', 'writes_table', 'migrates_table')"
        " ORDER BY c.ma_nut_nguon, c.dong_bang_chung, nd.id_nut"
    ).fetchall()
    out: dict[int, list[Access]] = {}
    for r in rows:
        table = by_node.get(r["dst"])
        if table is None:
            continue
        if keep_file is not None and r["file"] is not None and not keep_file(r["file"]):
            continue
        if tables_by_name and reader is not None and len(tables_by_name.get(table.name.lower(), ())) > 1:
            snippet = reader.snippet(r["file"], r["line"]) or reader.line(r["file"], r["line"])
            keep_edge, _, _ = resolve_schema_match(snippet, table, tables_by_name)
            if not keep_edge:
                continue
        out.setdefault(int(r["src"]), []).append(
            Access(f"db:{table.full_name}", r["subtype"], r["file"], r["line"], r["confidence"], float(r["score"]))
        )
    return out


def _load_flows(conn: sqlite3.Connection) -> list[Flow]:
    rows = conn.execute(
        "SELECT l.ma_luong, l.ma_nut_vao, l.ten, l.loai_vao, l.mo_ta_vao, l.so_buoc, l.diem, l.bi_cat,"
        "       n.dong_bat_dau AS line, t.duong_dan_tuong_doi AS file, k.ten AS block"
        " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao"
        " LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " LEFT JOIN khoi_kien_truc k ON k.ma_khoi = n.ma_khoi"
        " ORDER BY l.diem DESC, l.ten ASC, l.ma_luong ASC"
    ).fetchall()
    flows = {
        int(r["ma_luong"]): Flow(
            int(r["ma_luong"]), int(r["ma_nut_vao"]), r["ten"], r["loai_vao"], r["mo_ta_vao"], r["file"], r["line"],
            r["block"], int(r["so_buoc"]), float(r["diem"]), bool(r["bi_cat"]),
        )
        for r in rows
    }
    for r in conn.execute("SELECT ma_luong, thu_tu, ma_nut, ma_nut_goi, dong_bang_chung FROM buoc_luong ORDER BY ma_luong, thu_tu"):
        flow = flows.get(int(r["ma_luong"]))
        if flow is not None:
            flow.steps.append(Step(int(r["thu_tu"]), int(r["ma_nut"]), r["ma_nut_goi"], r["dong_bang_chung"]))
    return list(flows.values())


def _blocked_nodes(conn: sqlite3.Connection, keep_file: Callable[[str], bool]) -> set[int]:
    """Nút của luồng nằm ở tệp bị `SourcePolicy` chặn (chỉ tính khi có chính sách)."""
    rows = conn.execute(
        "SELECT DISTINCT n.ma_nut AS pk, t.duong_dan_tuong_doi AS file FROM buoc_luong b"
        " JOIN nut n ON n.ma_nut = b.ma_nut LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ).fetchall()
    return {int(r["pk"]) for r in rows if r["file"] is not None and not keep_file(r["file"])}


def load_context(store: GraphStore, root: Path, keep_file: Callable[[str], bool] | None) -> Context:
    snap = DbStore(store.conn).load_snapshot()
    allowed, _ = _filter_snapshot(snap, keep_file)
    by_node = {t.node_id: t for t in allowed if t.node_id}
    tables_by_name: dict[str, list[Any]] = {}
    for t in allowed:
        tables_by_name.setdefault(t.name.lower(), []).append(t)
    tables = {f"db:{t.full_name}": _table_entry(t) for t in allowed}
    reader = _LineReader(root)
    accesses = (
        _load_accesses(store.conn, by_node, keep_file, tables_by_name=tables_by_name, reader=reader)
        if by_node
        else {}
    )
    flows = _load_flows(store.conn)
    blocked = _blocked_nodes(store.conn, keep_file) if keep_file is not None else set()
    return Context(tables, accesses, flows, reader, blocked, tables_by_name, TransactionIndex(reader))


def visible_steps(flow: Flow, blocked: set[int]) -> list[Step]:
    """Các bước còn thấy được: điểm vào và mọi bước mà cả chuỗi người gọi đều không bị chặn (cây con dưới nút bị chặn biến mất)."""
    if flow.entry_pk in blocked:
        return []
    seen: set[int] = set()
    out: list[Step] = []
    for step in flow.steps:
        if step.pk in blocked:
            continue
        if step.caller_pk is not None and step.caller_pk not in seen:
            continue
        seen.add(step.pk)
        out.append(step)
    return out


def write_ops(ctx: Context, access: Access) -> tuple[str, ...]:
    """Chữ cái thao tác của một liên kết: đọc `R`; ghi theo dòng bằng chứng, không nhận ra thì `W`; di trú không có chữ cái."""
    if access.subtype == "reads_table":
        return ("R",)
    if access.subtype == "migrates_table":
        return ()
    table = ctx.tables.get(access.table_id) or {}
    label = str(table.get("label") or "")
    if not label:
        # Ngữ cảnh tối giản (test/DFD dựng tay) không có bảng đầy đủ: lấy tên bảng từ id `db:<schema>.<tên>`.
        label = access.table_id.removeprefix("db:").rsplit(".", 1)[-1]
    return classify_write_ops_for_table(
        ctx.reader.line(access.file, access.line) or "", label, edge_score=access.score,
    ) or ("W",)


def _sorted_ops(ops: set[str]) -> list[str]:
    return sorted(ops, key=_OP_ORDER.index)


def flow_accesses(ctx: Context, steps: list[Step]) -> list[tuple[Step, Access]]:
    return [(s, a) for s in steps for a in ctx.accesses.get(s.pk, ())]


def summarize_flow(ctx: Context, flow: Flow) -> dict[str, Any] | None:
    """Dòng tóm tắt của một luồng, hoặc `None` khi luồng không chạm bảng nào (sau khi áp `SourcePolicy`)."""
    steps = visible_steps(flow, ctx.blocked)
    hits = flow_accesses(ctx, steps)
    if not hits:
        return None
    tx_seen: dict[str, TransactionBoundary] = {}
    if ctx.tx_index is not None:
        for _, access in hits:
            tx = ctx.tx_index.find(access.file, access.line)
            if tx is not None:
                tx_seen.setdefault(tx.id, tx)
    txs = sorted(tx_seen.values(), key=lambda b: (b.file, b.line_start))
    return {
        "id": flow.id,
        "name": flow.name,
        "kind": flow.kind,
        "detail": flow.detail,
        "file": flow.entry_file,
        "line": flow.entry_line,
        "block": flow.block,
        "steps": len(steps),
        "access_steps": len({s.pk for s, _ in hits}),
        "tables": list(dict.fromkeys(a.table_id for _, a in hits)),
        "reads": sum(1 for _, a in hits if a.subtype == "reads_table"),
        "writes": sum(1 for _, a in hits if a.subtype != "reads_table"),
        "criticality": round(flow.criticality, 3),
        "truncated": flow.truncated,
        "transactions": [tx.to_dict() for tx in txs],
    }


def summarize_flows(ctx: Context) -> list[dict[str, Any]]:
    """Mỗi luồng chạm bảng một dòng tóm tắt (đã sắp theo độ quan trọng của luồng)."""
    return [s for flow in ctx.flows if (s := summarize_flow(ctx, flow)) is not None]


def list_access_flows(store: GraphStore, root: Path, *, keep_file: Callable[[str], bool] | None = None) -> dict[str, Any]:
    """Trả `DbAccessFlowList`: các luồng chạm bảng (tối đa `MAX_LISTED_FLOWS`, theo độ quan trọng) và số liệu tổng."""
    ctx = load_context(store, root, keep_file)
    summaries = summarize_flows(ctx)
    by_kind = {k: sum(1 for f in summaries if f["kind"] == k) for k in FLOW_KINDS}
    touched = {t for f in summaries for t in f["tables"]}
    stats = {
        "flows_total": len(ctx.flows),
        "flows_with_access": len(summaries),
        "tables": len(ctx.tables),
        "tables_touched": len(touched),
        "by_kind": by_kind,
    }
    reason = None if summaries else ("no_flows" if not ctx.flows else "no_links")
    shown = summaries[:MAX_LISTED_FLOWS]
    tables = [ctx.tables[t] for t in ctx.tables if t in touched]
    return {
        "status": "ready" if summaries else "empty",
        "reason": reason,
        "flows": shown,
        "tables": tables,
        "truncated": len(summaries) > len(shown),
        "stats": stats,
    }


# --- chi tiết một luồng: lifeline và thông điệp -----------------------------------------------------------------

@dataclass
class _Node:
    pk: int
    label: str
    kind: str
    file: str | None
    line: int | None
    owner: str | None
    parent: int | None
    call_line: int | None
    order: int
    children: list[int] = field(default_factory=list)


def _method_label(label: str, owner: str | None, kind: str) -> str:
    name = label[:-2] if label.endswith("()") else label
    if owner and name.startswith(owner + "."):
        name = name[len(owner) + 1 :]
    name = name.lstrip(".") or label
    return f"{name}()" if kind in ("function", "method") else name


def _load_nodes(store: GraphStore, steps: list[Step]) -> dict[int, _Node]:
    pks = sorted({s.pk for s in steps})
    marks = ",".join("?" * len(pks))
    rows = store.conn.execute(
        f"SELECT n.ma_nut AS pk, n.nhan AS label, n.loai_nut AS kind, n.dong_bat_dau AS line, t.duong_dan_tuong_doi AS file"
        f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
        pks,
    ).fetchall()
    owners = _owners_by_pk(store.conn, pks)
    info = {int(r["pk"]): r for r in rows}
    nodes: dict[int, _Node] = {}
    for s in steps:
        r = info.get(s.pk)
        if r is None:
            continue
        owner = owners.get(s.pk)
        label = _method_label(_display_label(r["label"], owner), owner, r["kind"])
        nodes[s.pk] = _Node(s.pk, label, r["kind"], r["file"], r["line"], owner, s.caller_pk, s.line, s.order)
    for node in nodes.values():
        if node.parent is not None and node.parent in nodes:
            nodes[node.parent].children.append(node.pk)
    return nodes


def _group_accesses(ctx: Context, pk: int) -> list[dict[str, Any]]:
    """Gộp các liên kết của một hàm theo (bảng, loại): một thông điệp, hợp chữ cái, dòng đầu tiên làm bằng chứng."""
    groups: dict[tuple[str, str], dict[str, Any]] = {}
    for a in ctx.accesses.get(pk, ()):
        g = groups.setdefault(
            (a.table_id, a.subtype),
            {"table": a.table_id, "subtype": a.subtype, "kind": _SUBTYPE_KIND[a.subtype], "ops": set(), "file": a.file, "line": a.line,
             "count": 0, "score": a.score, "confidence": a.confidence},
        )
        g["ops"].update(write_ops(ctx, a))
        g["count"] += 1
        g["score"] = min(g["score"], a.score)
        if a.confidence != "EXTRACTED":
            g["confidence"] = a.confidence
        if a.line is not None and (g["line"] is None or a.line < g["line"]):
            g["line"] = a.line
    return list(groups.values())


def _needed(nodes: dict[int, _Node], with_access: set[int], entry: int) -> set[int]:
    """Bước chạm bảng và mọi tổ tiên của chúng tới điểm vào."""
    keep: set[int] = {entry}
    for pk in with_access:
        cur: int | None = pk
        while cur is not None and cur in nodes and cur not in keep:
            keep.add(cur)
            cur = nodes[cur].parent
    return keep


def _events(ctx: Context, nodes: dict[int, _Node], keep: set[int], pk: int) -> list[tuple[int, int, str, Any]]:
    """Sự kiện của một hàm theo thứ tự dòng trong thân: lời gọi hàm con và truy cập bảng."""
    far = 1 << 30
    ev: list[tuple[int, int, str, Any]] = []
    for child in nodes[pk].children:
        if child in keep:
            ev.append((nodes[child].call_line or far, nodes[child].order, "call", child))
    for g in _group_accesses(ctx, pk):
        ev.append((g["line"] or far, far, "access", g))
    ev.sort(key=lambda e: (e[0], e[1]))
    return ev


def _flatten(ctx: Context, nodes: dict[int, _Node], keep: set[int], entry: int) -> list[dict[str, Any]]:
    """Cây đã cắt tỉa → danh sách thông điệp (cuộc gọi và truy cập) theo thứ tự thực thi."""
    out: list[dict[str, Any]] = []

    def walk(pk: int) -> None:
        for _line, _order, kind, payload in _events(ctx, nodes, keep, pk):
            if kind == "call":
                # F7: `src` là người gọi thật (dùng cho tệp:dòng bằng chứng), `anchor` chỉ để vẽ mũi tên.
                out.append({"kind": "call", "src": pk, "actual": pk, "dst": payload, "collapsed": 0})
                walk(payload)
            else:
                out.append({"kind": payload["kind"], "src": pk, "access": payload})

    walk(entry)
    return out


def _lifeline_key(node: _Node) -> tuple[str, str]:
    return (node.file or "", node.owner or "")


def _lifeline_label(node: _Node) -> str:
    return node.owner or (PurePosixPath(node.file).stem if node.file else node.label)


def get_access_flow(
    store: GraphStore,
    root: Path,
    flow_id: int,
    *,
    keep_file: Callable[[str], bool] | None = None,
    full: bool = False,
) -> dict[str, Any] | None:
    """Trả `DbAccessFlow` (lifeline + thông điệp của một luồng chạm bảng) hoặc `None` khi không có luồng đó hay luồng không chạm bảng."""
    ctx = load_context(store, root, keep_file)
    flow = next((f for f in ctx.flows if f.id == flow_id), None)
    if flow is None:
        return None
    steps = visible_steps(flow, ctx.blocked)
    with_access = {s.pk for s, _ in flow_accesses(ctx, steps)}
    if not with_access:
        return None
    nodes = _load_nodes(store, steps)
    if flow.entry_pk not in nodes:
        return None
    with_access &= set(nodes)
    keep = _needed(nodes, with_access, flow.entry_pk)
    raw = _flatten(ctx, nodes, keep, flow.entry_pk)
    summary = summarize_flow(ctx, flow)
    result = _compose(ctx, nodes, flow, raw, full=full)
    result["flow"] = summary
    result["stats"]["steps_total"] = len(steps)
    result["stats"]["access_steps"] = len(with_access)
    # F8: bước bị SourcePolicy loại khác với bước chỉ thu gọn/ẩn để vẽ (messages_hidden, collapsed).
    result["stats"]["steps_filtered"] = max(0, flow.step_count - len(steps))
    return result


def _compose(ctx: Context, nodes: dict[int, _Node], flow: Flow, raw: list[dict[str, Any]], *, full: bool) -> dict[str, Any]:
    """Gán lifeline, áp giới hạn (chế độ gọn) và đánh số thông điệp."""
    code_keys: dict[tuple[str, str], int] = {}
    for pk in [flow.entry_pk, *(m["dst"] for m in raw if m["kind"] == "call"), *(m["src"] for m in raw)]:
        code_keys.setdefault(_lifeline_key(nodes[pk]), len(code_keys))
    tables = list(dict.fromkeys(m["access"]["table"] for m in raw if m["kind"] != "call"))
    merged_db = not full and len(code_keys) + len(tables) > MAX_LIFELINES

    access_count: dict[tuple[str, str], int] = {}
    for m in raw:
        if m["kind"] != "call":
            access_count[_lifeline_key(nodes[m["src"]])] = access_count.get(_lifeline_key(nodes[m["src"]]), 0) + 1
    kept_keys = set(code_keys)
    hidden_messages = 0
    if not full:
        db_slots = 0 if not tables else (1 if merged_db else len(tables))
        budget = max(1, MAX_LIFELINES - db_slots)
        if len(code_keys) > budget:
            entry_key = _lifeline_key(nodes[flow.entry_pk])
            rest = sorted((k for k in code_keys if k != entry_key), key=lambda k: (-access_count.get(k, 0), code_keys[k]))
            kept_keys = {entry_key, *rest[: budget - 1]}

    def kept(pk: int) -> bool:
        return _lifeline_key(nodes[pk]) in kept_keys

    def anchor(pk: int) -> tuple[int, int]:
        """Người gọi gần nhất ở lifeline còn hiện và số bước bị ẩn nằm giữa."""
        hops, cur = 0, nodes[pk].parent
        while cur is not None and not kept(cur):
            hops += 1
            cur = nodes[cur].parent
        return (cur if cur is not None else flow.entry_pk), hops

    messages: list[dict[str, Any]] = []
    for m in raw:
        if m["kind"] == "call":
            if not kept(m["dst"]):
                continue  # lời gọi vào lifeline bị ẩn: được tính vào "N bước" của mũi tên tới lifeline còn hiện bên dưới
            src, hops = anchor(m["dst"])
            messages.append({"kind": "call", "src": src, "actual": m.get("actual", m["src"]), "dst": m["dst"], "collapsed": hops})
        else:
            if not kept(m["src"]):
                hidden_messages += 1
                continue
            messages.append(m)

    if not full and len(messages) > MAX_MESSAGES:
        hidden_messages += len(messages) - MAX_MESSAGES
        messages = messages[:MAX_MESSAGES]

    return _render(ctx, nodes, flow, messages, tables, merged_db=merged_db, hidden=hidden_messages, compact=not full, total=len(raw))


def _render(
    ctx: Context,
    nodes: dict[int, _Node],
    flow: Flow,
    messages: list[dict[str, Any]],
    tables: list[str],
    *,
    merged_db: bool,
    hidden: int,
    compact: bool,
    total: int,
) -> dict[str, Any]:
    used_code: dict[tuple[str, str], dict[str, Any]] = {}

    def code_lifeline(pk: int) -> str:
        key = _lifeline_key(nodes[pk])
        if key not in used_code:
            node = nodes[pk]
            used_code[key] = {"id": f"L{len(used_code)}", "kind": "code", "label": _lifeline_label(node), "file": node.file}
        return str(used_code[key]["id"])

    code_lifeline(flow.entry_pk)
    out_msgs: list[dict[str, Any]] = []
    shown_tables: list[str] = []
    for m in messages:
        if m["kind"] == "call":
            src = code_lifeline(m["src"])
            dst = code_lifeline(m["dst"])
            callee = nodes[m["dst"]]
            # F7: tệp của người gọi thật, không phải lifeline neo mũi tên ở chế độ gọn.
            caller = nodes[m.get("actual", m["src"])]
            out_msgs.append(
                {"kind": "call", "from": src, "to": dst, "label": callee.label, "table": None, "table_label": None, "ops": [],
                 "file": caller.file, "line": callee.call_line, "collapsed": m["collapsed"],
                 "confidence": None, "weak": False}
            )
        else:
            g = m["access"]
            src = code_lifeline(m["src"])
            if g["table"] not in shown_tables:
                shown_tables.append(g["table"])
            ops = _sorted_ops(g["ops"])
            snippet = ctx.reader.snippet(g["file"], g["line"]) or ctx.reader.line(g["file"], g["line"])
            op_source = classify_operation_source(
                snippet,
                edge_score=g["score"],
                subtype=str(g.get("subtype") or "reads_table"),
            )
            out_msgs.append(
                {"kind": g["kind"], "from": src, "to": "D" if merged_db else f"T:{g['table']}", "label": "", "table": g["table"],
                 "table_label": ctx.tables[g["table"]]["label"], "ops": ops, "file": g["file"], "line": g["line"],
                 "collapsed": 0, "confidence": g["confidence"], "weak": g["score"] < WEAK_SCORE,
                 "source": op_source, "dynamic_sql": op_source == "raw_dynamic"}
            )
    lifelines = [*used_code.values()]
    if merged_db and shown_tables:
        lifelines.append({"id": "D", "kind": "db", "label": "", "file": None, "tables": shown_tables})
    else:
        lifelines.extend({"id": f"T:{t}", "kind": "db", "label": ctx.tables[t]["label"], "file": None, "tables": [t]} for t in shown_tables)
    for i, msg in enumerate(out_msgs):
        msg["index"] = i
    return {
        "lifelines": lifelines,
        "messages": out_msgs,
        "compact": compact,
        "truncated": hidden > 0,
        "stats": {
            "messages_total": total,
            "messages_shown": len(out_msgs),
            "messages_hidden": hidden,
            "lifelines_shown": len(lifelines),
            "tables": len(tables),
        },
    }
