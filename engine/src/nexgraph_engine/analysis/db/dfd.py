"""Sơ đồ luồng dữ liệu (DFD): tác nhân ngoài → tiến trình → kho dữ liệu, suy ra từ các luồng chạm bảng.

Dùng chung bộ nạp với `access_flows` (cùng nguồn `luong`/`buoc_luong` và cạnh `REFERENCES`), không đổi schema SQLite v9.

Quy ước (kế hoạch mục 3.2), mọi thứ là **suy ra**, không bịa tên nghiệp vụ:
- **Tác nhân ngoài** suy từ loại điểm vào của luồng (`route` = máy khách HTTP, `cli` = người dùng dòng lệnh, `event` = nguồn sự kiện,
  `main`/`root` = người dùng); engine chỉ trả `kind`, giao diện đặt nhãn và gắn "suy ra từ loại điểm vào".
- **Tiến trình** = khối kiến trúc của nút điểm vào; luồng cùng khối gộp thành một tiến trình. Điểm vào chưa thuộc khối nào thì rơi về
  thư mục cấp 1 của tệp (`source: "directory"`), không có thư mục thì gom vào tiến trình gốc dự án (`source: "root"`).
- **Kho dữ liệu** = bảng. Đọc: kho → tiến trình; ghi và di trú: tiến trình → kho. Chữ cái ghi (C/U/D/W) lấy từ dòng bằng chứng.
- Truy cập đi qua một luồng từ điểm vào mới có mặt ở đây; mã chạy ngoài mọi luồng (script, seed) chỉ hiện ở Ma trận CRUD.
- `SourcePolicy` áp như `access_flows`: bước ở tệp bị chặn (và nhánh dưới nó), liên kết ở tệp bị chặn, bảng bị chặn đều biến mất.
"""
from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.storage.store.graph_store import GraphStore

from .access_flows import FLOW_KINDS, Context, Flow, flow_accesses, load_context, visible_steps, write_ops
from .crud_matrix import WEAK_SCORE

MAX_REFS_PER_EDGE = 5
_OP_ORDER = "CRUDW"
_DIRECTION = {"reads_table": "read", "writes_table": "write", "migrates_table": "migrate"}


def _process_of(flow: Flow) -> tuple[str, str, str]:
    """(id, nhãn, nguồn) của tiến trình chứa điểm vào của luồng."""
    if flow.block:
        return f"proc:block:{flow.block}", flow.block, "block"
    parts = (flow.entry_file or "").split("/")
    if len(parts) > 1 and parts[0]:
        return f"proc:dir:{parts[0]}", parts[0], "directory"
    return "proc:root", "", "root"


def build_dfd(store: GraphStore, root: Path, *, keep_file: Callable[[str], bool] | None = None) -> dict[str, Any]:
    """Trả `DbDfd`: tác nhân ngoài, tiến trình, kho dữ liệu, luồng vào tiến trình và luồng dữ liệu có hướng."""
    ctx = load_context(store, root, keep_file)
    processes: dict[str, dict[str, Any]] = {}
    externals: dict[str, dict[str, Any]] = {}
    entries: dict[tuple[str, str], set[int]] = {}
    data: dict[tuple[str, str, str], dict[str, Any]] = {}
    with_access = 0
    in_block = 0

    for flow in ctx.flows:
        hits = flow_accesses(ctx, visible_steps(flow, ctx.blocked))
        if not hits:
            continue
        with_access += 1
        pid, label, source = _process_of(flow)
        if flow.block:
            in_block += 1
        proc = processes.setdefault(pid, {"id": pid, "label": label, "source": source, "flows": set(), "tables": set(), "kinds": set()})
        proc["flows"].add(flow.id)
        proc["kinds"].add(flow.kind)
        ext = externals.setdefault(f"ext:{flow.kind}", {"id": f"ext:{flow.kind}", "kind": flow.kind, "flows": set()})
        ext["flows"].add(flow.id)
        entries.setdefault((ext["id"], pid), set()).add(flow.id)
        for _step, access in hits:
            proc["tables"].add(access.table_id)
            edge = data.setdefault(
                (pid, access.table_id, _DIRECTION[access.subtype]),
                {"flows": set(), "ops": set(), "ref_count": 0, "refs": [], "score": access.score},
            )
            edge["flows"].add(flow.id)
            edge["ops"].update(write_ops(ctx, access))
            edge["ref_count"] += 1
            edge["score"] = min(edge["score"], access.score)
            if len(edge["refs"]) < MAX_REFS_PER_EDGE:
                edge["refs"].append({"file": access.file, "line": access.line})

    return _shape(ctx, processes, externals, entries, data, with_access, in_block)


def _shape(
    ctx: Context,
    processes: dict[str, dict[str, Any]],
    externals: dict[str, dict[str, Any]],
    entries: dict[tuple[str, str], set[int]],
    data: dict[tuple[str, str, str], dict[str, Any]],
    with_access: int,
    in_block: int,
) -> dict[str, Any]:
    store_ids = {t for (_p, t, _d) in data}
    stores = [ctx.tables[t] for t in ctx.tables if t in store_ids]
    proc_list = sorted(
        (
            {"id": p["id"], "label": p["label"], "source": p["source"], "flows": len(p["flows"]), "tables": len(p["tables"]),
             "kinds": [k for k in FLOW_KINDS if k in p["kinds"]]}
            for p in processes.values()
        ),
        key=lambda p: (-p["flows"], p["label"], p["id"]),
    )
    ext_list = [
        {"id": e["id"], "kind": e["kind"], "flows": len(e["flows"]), "inferred": True}
        for k in FLOW_KINDS
        if (e := externals.get(f"ext:{k}")) is not None
    ]
    entry_list = [
        {"from": ext, "to": pid, "flows": len(ids)}
        for (ext, pid), ids in sorted(entries.items(), key=lambda kv: (kv[0][1], kv[0][0]))
    ]
    flow_list = [
        {
            "id": f"{pid}>{tid}:{direction}",
            "process": pid,
            "store": tid,
            "direction": direction,
            "flows": len(e["flows"]),
            "ops": sorted(e["ops"], key=_OP_ORDER.index),
            "ref_count": e["ref_count"],
            "refs": e["refs"],
            "weak": e["score"] < WEAK_SCORE,
        }
        for (pid, tid, direction), e in sorted(data.items(), key=lambda kv: kv[0])
    ]
    flows_total = len(ctx.flows)
    return {
        "status": "ready" if flow_list else "empty",
        "reason": None if flow_list else ("no_flows" if not flows_total else "no_links"),
        "externals": ext_list,
        "processes": proc_list,
        "stores": stores,
        "entries": entry_list,
        "flows": flow_list,
        "stats": {
            "flows_total": flows_total,
            "flows_with_access": with_access,
            "flows_in_block": in_block,
            "processes": len(proc_list),
            "stores": len(stores),
            "externals": len(ext_list),
        },
    }
