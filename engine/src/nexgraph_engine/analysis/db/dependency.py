"""Phụ thuộc và thứ tự bảng: hạng topo, thứ tự tạo/xoá, vòng khoá ngoại, fan-in/fan-out.

Hàm thuần trên kết quả `get_db_schema` (đã lọc `SourcePolicy`), nên không chạm vào cơ sở dữ liệu và không thể lộ bảng bị
chặn. Không đổi schema SQLite v9 và không thêm công cụ MCP.

Quy ước:
- Cạnh đi từ bảng con (giữ khoá ngoại) tới bảng cha (được tham chiếu). Bảng cha phải tạo trước, nên **hạng 0 = tạo trước**.
- Hạng của một bảng là `1 + max(hạng các bảng cha)` (đường dài nhất), nên hạng chính là số bước phụ thuộc tối thiểu để tới
  được bảng đó từ một bảng không phụ thuộc ai.
- Vòng khoá ngoại là thành phần liên thông mạnh (SCC) có từ hai bảng; mọi bảng trong vòng dùng chung một hạng và không thể
  xếp thứ tự chỉ bằng khoá ngoại (phải tạo bảng rồi thêm ràng buộc sau bằng `ALTER TABLE`). Tự tham chiếu (cây danh mục,
  `parentID`) KHÔNG phải vòng và không ảnh hưởng hạng; nó chỉ gắn cờ `self_reference`.
- View không tham gia thứ tự (lược đồ không ghi view đọc bảng nào), chỉ được đếm ở `stats.views_skipped`.
- `fan_in` / `fan_out` đếm số bảng *khác* tham chiếu tới / được tham chiếu bởi bảng đó (không đếm số cột, không đếm tự thân),
  nên bảng "trung tâm" là bảng có `fan_in` cao.
"""
from __future__ import annotations

from collections import defaultdict
from typing import Any

# Thứ tự hiển thị khi một cặp bảng có nhiều khoá ngoại với hành vi xoá khác nhau: từ mạnh nhất tới yếu nhất.
_ACTION_ORDER = ("CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT", "NO ACTION")


def _action_rank(action: str) -> int:
    """Hành vi lạ (nguồn dữ liệu ghi chuỗi khác) xếp cuối thay vì làm hỏng cả góc nhìn."""
    return _ACTION_ORDER.index(action) if action in _ACTION_ORDER else len(_ACTION_ORDER)


def _strongly_connected(nodes: list[str], parents: dict[str, set[str]]) -> list[list[str]]:
    """Tarjan lặp (không đệ quy, an toàn với chuỗi bảng dài).

    Mỗi thành phần được trả về *sau* mọi thành phần mà nó trỏ tới, tức bảng cha luôn đứng trước bảng con.
    """
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    components: list[list[str]] = []

    for root in nodes:
        if root in index:
            continue
        index[root] = low[root] = len(index)
        stack.append(root)
        on_stack.add(root)
        work = [(root, iter(sorted(parents[root])))]
        while work:
            node, neighbours = work[-1]
            descended = False
            for nxt in neighbours:
                if nxt not in index:
                    index[nxt] = low[nxt] = len(index)
                    stack.append(nxt)
                    on_stack.add(nxt)
                    work.append((nxt, iter(sorted(parents[nxt]))))
                    descended = True
                    break
                if nxt in on_stack:
                    low[node] = min(low[node], index[nxt])
            if descended:
                continue
            work.pop()
            if work:
                above = work[-1][0]
                low[above] = min(low[above], low[node])
            if low[node] == index[node]:
                component: list[str] = []
                while True:
                    member = stack.pop()
                    on_stack.discard(member)
                    component.append(member)
                    if member == node:
                        break
                components.append(component)
    return components


def build_dependency_order(schema: dict[str, Any]) -> dict[str, Any]:
    """Dựng hợp đồng `DbDependencyOrder` từ hợp đồng `DbSchemaGraph`."""
    all_tables: list[dict[str, Any]] = list(schema.get("tables") or ())
    tables = [t for t in all_tables if t.get("kind") != "view"]
    by_id = {t["id"]: t for t in tables}
    status = schema.get("status", "ready")

    parents: dict[str, set[str]] = {tid: set() for tid in by_id}
    children: dict[str, set[str]] = {tid: set() for tid in by_id}
    pair_columns: dict[tuple[str, str], list[str]] = defaultdict(list)
    pair_actions: dict[tuple[str, str], set[str]] = defaultdict(set)
    self_ref: set[str] = set()
    for rel in schema.get("relations") or ():
        src, dst = rel["source_table_id"], rel["target_table_id"]
        if src not in by_id or dst not in by_id:
            continue
        if src == dst:
            self_ref.add(src)
            continue
        parents[src].add(dst)
        children[dst].add(src)
        column = rel["source_column_name"]
        if column not in pair_columns[(src, dst)]:
            pair_columns[(src, dst)].append(column)
        pair_actions[(src, dst)].add(rel.get("on_delete") or "NO ACTION")

    components = _strongly_connected(sorted(by_id), parents)
    component_of = {member: i for i, comp in enumerate(components) for member in comp}
    component_rank: list[int] = []
    for i, comp in enumerate(components):
        upstream = {component_of[p] for member in comp for p in parents[member]} - {i}
        # Thứ tự Tarjan đảm bảo mọi thành phần cha đã có hạng.
        component_rank.append(1 + max((component_rank[u] for u in upstream), default=-1))

    def label_key(tid: str) -> tuple[str, str]:
        return by_id[tid]["name"].lower(), tid

    cycles = sorted(
        (sorted(comp, key=label_key) for comp in components if len(comp) >= 2),
        key=lambda comp: label_key(comp[0]),
    )
    cycle_index = {member: i for i, comp in enumerate(cycles) for member in comp}

    rank_of = {tid: component_rank[component_of[tid]] for tid in by_id}
    rows = [
        {
            "id": t["id"],
            "label": t["name"],
            "schema": t["schema"],
            "full_name": t["full_name"],
            "kind": t["kind"],
            "rank": rank_of[t["id"]],
            "fan_in": len(children[t["id"]]),
            "fan_out": len(parents[t["id"]]),
            "in_cycle": t["id"] in cycle_index,
            "cycle": cycle_index.get(t["id"]),
            "self_reference": t["id"] in self_ref,
        }
        for t in tables
    ]
    rows.sort(key=lambda r: (r["rank"], *label_key(r["id"])))

    rank_count = (max(rank_of.values()) + 1) if rank_of else 0
    ranks: list[list[str]] = [[] for _ in range(rank_count)]
    for row in rows:
        ranks[row["rank"]].append(row["id"])

    edges = [
        {
            "id": f"dep:{src}>{dst}",
            "from": src,
            "to": dst,
            "columns": columns,
            "on_delete": sorted(pair_actions[(src, dst)], key=_action_rank),
            "in_cycle": component_of[src] == component_of[dst],
        }
        for (src, dst), columns in sorted(pair_columns.items(), key=lambda kv: (label_key(kv[0][0]), label_key(kv[0][1])))
    ]

    return {
        "status": status,
        "tables": rows,
        "edges": edges,
        "ranks": ranks,
        "create_order": [tid for rank in ranks for tid in rank],
        # Xoá bảng con trước bảng cha: hạng cao nhất đi trước.
        "drop_order": [r["id"] for r in sorted(rows, key=lambda r: (-r["rank"], *label_key(r["id"])))],
        "cycles": cycles,
        "stats": {
            "tables": len(rows),
            "edges": len(edges),
            "ranks": rank_count,
            "cycles": len(cycles),
            "self_references": len(self_ref),
            "views_skipped": len(all_tables) - len(tables),
        },
    }
