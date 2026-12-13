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

Ba mức chi tiết, cùng một hình dạng kết quả (`level`, `parent` cho biết đang ở mức nào):
- **Mức 0 (ngữ cảnh)**: một tiến trình `proc:system` ("hệ thống") và một kho `db:*` ("cơ sở dữ liệu") gom mọi bảng; chỉ còn tác nhân
  ngoài, hướng đọc/ghi và số luồng. `stats.stores` vẫn là số bảng thật.
- **Mức 1** (mặc định): tiến trình theo khối kiến trúc, kho là từng bảng.
- **Mức 2** (`build_dfd_process`): chia nhỏ **một** tiến trình của mức 1 thành các điểm vào của nó (`proc:entry:<mã luồng>`, mỗi điểm vào
  một tiến trình, kèm tệp và dòng để mở mã); kho là các bảng mà những điểm vào đó chạm tới.
"""
from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.storage.store.graph_store import GraphStore

from .access_flows import FLOW_KINDS, Context, Flow, flow_accesses, load_context, visible_steps, write_ops
from .crud_matrix import WEAK_SCORE

MAX_REFS_PER_EDGE = 5
SYSTEM_PROCESS_ID = "proc:system"
DATABASE_STORE_ID = "db:*"
_DATABASE_STORE: dict[str, Any] = {"id": DATABASE_STORE_ID, "label": "", "full_name": "", "schema": None, "kind": "database"}
_OP_ORDER = "CRUDW"
_DIRECTION = {"reads_table": "read", "writes_table": "write", "migrates_table": "migrate"}


def _process_of(flow: Flow) -> tuple[str, str, str]:
    """(id, nhãn, nguồn) của tiến trình mức 1 chứa điểm vào của luồng."""
    if flow.block:
        return f"proc:block:{flow.block}", flow.block, "block"
    parts = (flow.entry_file or "").split("/")
    if len(parts) > 1 and parts[0]:
        return f"proc:dir:{parts[0]}", parts[0], "directory"
    return "proc:root", "", "root"


def build_dfd(store: GraphStore, root: Path, *, keep_file: Callable[[str], bool] | None = None, level: int = 1) -> dict[str, Any]:
    """Trả `DbDfd` ở mức 0 (ngữ cảnh) hoặc mức 1 (mặc định): tác nhân ngoài, tiến trình, kho, luồng vào tiến trình và luồng dữ liệu có hướng."""
    if level not in (0, 1):
        raise ValueError("level phải là 0 hoặc 1; mức 2 dùng build_dfd_process")
    result = _build(load_context(store, root, keep_file), level=level, process=None)
    assert result is not None  # chỉ trả None khi hỏi mức 2 về một tiến trình không tồn tại
    return result


def build_dfd_process(
    store: GraphStore, root: Path, process_id: str, *, keep_file: Callable[[str], bool] | None = None
) -> dict[str, Any] | None:
    """DFD mức 2 của một tiến trình mức 1 (`proc:block:…`, `proc:dir:…`, `proc:root`); None nếu không có tiến trình đó chạm bảng."""
    return _build(load_context(store, root, keep_file), level=2, process=process_id)


def _build(ctx: Context, *, level: int, process: str | None) -> dict[str, Any] | None:
    processes: dict[str, dict[str, Any]] = {}
    externals: dict[str, dict[str, Any]] = {}
    entries: dict[tuple[str, str], set[int]] = {}
    data: dict[tuple[str, str, str], dict[str, Any]] = {}
    real_tables: set[str] = set()
    parent: dict[str, str] | None = None
    with_access = 0
    in_block = 0

    for flow in ctx.flows:
        parent_id, parent_label, parent_source = _process_of(flow)
        if process is not None and parent_id != process:
            continue
        hits = flow_accesses(ctx, visible_steps(flow, ctx.blocked))
        if not hits:
            continue
        if process is not None and parent is None:
            parent = {"id": parent_id, "label": parent_label, "source": parent_source}
        with_access += 1
        if flow.block:
            in_block += 1
        if level == 0:
            pid, label, source = SYSTEM_PROCESS_ID, "", "system"
        elif process is not None:
            pid, label, source = f"proc:entry:{flow.id}", flow.name, "entry"
        else:
            pid, label, source = parent_id, parent_label, parent_source
        proc = processes.setdefault(
            pid,
            {
                "id": pid,
                "label": label,
                "source": source,
                "flows": set(),
                "tables": set(),
                "kinds": set(),
                "file": flow.entry_file if source == "entry" else None,
                "line": flow.entry_line if source == "entry" else None,
            },
        )
        proc["flows"].add(flow.id)
        proc["kinds"].add(flow.kind)
        ext = externals.setdefault(f"ext:{flow.kind}", {"id": f"ext:{flow.kind}", "kind": flow.kind, "flows": set()})
        ext["flows"].add(flow.id)
        entries.setdefault((ext["id"], pid), set()).add(flow.id)
        for _step, access in hits:
            real_tables.add(access.table_id)
            store_id = DATABASE_STORE_ID if level == 0 else access.table_id
            proc["tables"].add(access.table_id)
            edge = data.setdefault(
                (pid, store_id, _DIRECTION[access.subtype]),
                {"flows": set(), "ops": set(), "ref_count": 0, "refs": [], "score": access.score},
            )
            edge["flows"].add(flow.id)
            edge["ops"].update(write_ops(ctx, access))
            edge["ref_count"] += 1
            edge["score"] = min(edge["score"], access.score)
            if len(edge["refs"]) < MAX_REFS_PER_EDGE:
                edge["refs"].append({"file": access.file, "line": access.line})

    if process is not None and parent is None:
        return None
    return _shape(ctx, processes, externals, entries, data, real_tables, with_access, in_block, level, parent)


def _shape(
    ctx: Context,
    processes: dict[str, dict[str, Any]],
    externals: dict[str, dict[str, Any]],
    entries: dict[tuple[str, str], set[int]],
    data: dict[tuple[str, str, str], dict[str, Any]],
    real_tables: set[str],
    with_access: int,
    in_block: int,
    level: int,
    parent: dict[str, str] | None,
) -> dict[str, Any]:
    store_ids = {t for (_p, t, _d) in data}
    stores = [_DATABASE_STORE] if level == 0 and store_ids else [ctx.tables[t] for t in ctx.tables if t in store_ids]
    # Mức 2 xếp các điểm vào theo số bảng chúng chạm (mỗi điểm vào chỉ có một luồng nên số luồng không phân biệt được).
    proc_list = sorted(
        (
            {
                "id": p["id"],
                "label": p["label"],
                "source": p["source"],
                "flows": len(p["flows"]),
                "tables": len(p["tables"]),
                "kinds": [k for k in FLOW_KINDS if k in p["kinds"]],
                "file": p["file"],
                "line": p["line"],
            }
            for p in processes.values()
        ),
        key=lambda p: (-p["tables"] if level == 2 else -p["flows"], p["label"], p["id"]),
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
        "level": level,
        "parent": parent,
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
            "stores": len(real_tables),
            "externals": len(ext_list),
        },
    }
