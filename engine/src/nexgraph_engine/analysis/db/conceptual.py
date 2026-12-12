"""ERD khái niệm: suy bản số và nhận diện bảng trung gian từ hợp đồng `DbSchemaGraph`.

Hàm thuần trên kết quả `get_db_schema` (đã lọc `SourcePolicy`), nên không chạm vào cơ sở dữ liệu và không thể lộ bảng
bị chặn. Chỉ suy từ ràng buộc khai báo; mọi thứ mang tính heuristic (bảng trung gian) đều gắn `inferred: true`.

Quy tắc (xem `docs/plans/2026-12-12-nang-cap-co-so-du-lieu-da-so-do.md`, mục 3.1):
- Phía khoá ngoại (`to_card`): mọi cột FK `NOT NULL` -> `1..1`, có cột cho phép NULL -> `0..1`.
- Phía bảng con (`from_card`): cột FK là khoá chính, có `UNIQUE`, hoặc trùng đúng một chỉ mục duy nhất -> `0..1`
  (quan hệ 1-1); còn lại `0..*`. Khoá chính ghép chỉ *chứa* FK thì vẫn là 1-N.
- Bảng trung gian: đúng hai FK (hai nhóm khoá) tới hai bảng khác nhau, mọi cột còn lại chỉ là cột kiểm toán hoặc khoá thay
  thế `id`, không bảng nào khác tham chiếu nó và cả hai FK đều `NOT NULL`. Hai điều kiện sau là chặn thận trọng: gộp một
  bảng đang được tham chiếu hoặc có FK tuỳ chọn thành đường N-N sẽ làm mất cạnh hay đổi nghĩa, nên giữ nguyên thực thể.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import Any

# So khớp sau khi bỏ gạch dưới và đổi chữ thường: `createdAt`, `created_at` đều thành `createdat`.
_AUDIT_COLUMNS = frozenset({"createdat", "updatedat", "deletedat", "createdby", "updatedby", "deletedby"})


@dataclass(frozen=True)
class _FkGroup:
    """Một ràng buộc khoá ngoại (khoá ghép gồm nhiều cột)."""

    source: str
    target: str
    columns: tuple[str, ...]
    target_columns: tuple[str, ...]
    on_delete: str


def _norm(name: str) -> str:
    return name.replace("_", "").replace("-", "").lower()


def _group_foreign_keys(relations: list[dict[str, Any]]) -> list[_FkGroup]:
    """Gom các dòng khoá ngoại cùng tên ràng buộc thành một nhóm; giữ thứ tự xuất hiện đầu tiên.

    Chỉ gộp khi cả cột nguồn lẫn cột đích đều chưa có trong nhóm: hai FK khác nhau mà bộ phân tích cùng gán một tên
    (ví dụ `senderID` và `receiverID` cùng trỏ `User.id`) không được dính thành một khoá ghép.
    """
    groups: list[dict[str, Any]] = []
    index: dict[tuple[str, str, str], dict[str, Any]] = {}
    for rel in relations:
        name = rel.get("constraint_name")
        src, dst = rel["source_table_id"], rel["target_table_id"]
        group = index.get((src, dst, name)) if name else None
        if group is not None and (
            rel["source_column_name"] in group["columns"] or rel["target_column_name"] in group["target_columns"]
        ):
            group = None
        if group is None:
            group = {
                "source": src,
                "target": dst,
                "columns": [],
                "target_columns": [],
                "on_delete": rel.get("on_delete", "NO ACTION"),
            }
            groups.append(group)
            if name:
                index[(src, dst, name)] = group
        group["columns"].append(rel["source_column_name"])
        group["target_columns"].append(rel["target_column_name"])
    return [
        _FkGroup(g["source"], g["target"], tuple(g["columns"]), tuple(g["target_columns"]), g["on_delete"])
        for g in groups
    ]


def _is_unique(table: dict[str, Any], columns: tuple[str, ...]) -> bool:
    """Tập cột `columns` có đảm bảo tối đa một dòng bảng con cho mỗi giá trị khoá cha hay không."""
    wanted = set(columns)
    pk = {c["name"] for c in table["columns"] if c.get("is_pk")}
    if pk and wanted == pk:
        return True
    if len(wanted) == 1:
        only = next(iter(wanted))
        if any(c["name"] == only and c.get("is_unique") for c in table["columns"]):
            return True
    return any(idx.get("is_unique") and set(idx.get("columns") or ()) == wanted for idx in table.get("indexes") or ())


def _is_nullable(table: dict[str, Any], columns: tuple[str, ...]) -> bool:
    by_name = {c["name"]: c for c in table["columns"]}
    return any(by_name.get(name, {}).get("is_nullable", True) for name in columns)


def _is_audit_or_surrogate(column: dict[str, Any]) -> bool:
    if _norm(column["name"]) in _AUDIT_COLUMNS:
        return True
    return column["name"].lower() == "id" and bool(column.get("is_pk"))


def _junction_pair(
    table: dict[str, Any],
    out: list[_FkGroup],
    incoming: Counter[str],
) -> tuple[_FkGroup, _FkGroup] | None:
    """Trả hai nhóm FK (theo thứ tự cột) nếu `table` là bảng trung gian thuần, ngược lại `None`."""
    if table.get("kind") != "table" or len(out) != 2 or incoming[table["id"]] > 0:
        return None
    first, second = sorted(out, key=lambda g: _first_column_order(table, g))
    if first.target == second.target or table["id"] in (first.target, second.target):
        return None
    fk_columns = {name for g in out for name in g.columns}
    if any(c["name"] not in fk_columns and not _is_audit_or_surrogate(c) for c in table["columns"]):
        return None
    if _is_nullable(table, first.columns) or _is_nullable(table, second.columns):
        return None
    return first, second


def _first_column_order(table: dict[str, Any], group: _FkGroup) -> int:
    orders = [c.get("order", 0) for c in table["columns"] if c["name"] in group.columns]
    return min(orders) if orders else 0


def _unique_id(base: str, seen: Counter[str]) -> str:
    seen[base] += 1
    return base if seen[base] == 1 else f"{base}#{seen[base]}"


def build_conceptual_model(schema: dict[str, Any]) -> dict[str, Any]:
    """Dựng mô hình ERD khái niệm (hợp đồng `DbConceptualModel`) từ hợp đồng `DbSchemaGraph`."""
    tables: list[dict[str, Any]] = list(schema.get("tables") or ())
    by_id = {t["id"]: t for t in tables}
    groups = [
        g for g in _group_foreign_keys(list(schema.get("relations") or ())) if g.source in by_id and g.target in by_id
    ]
    incoming: Counter[str] = Counter(g.target for g in groups if g.source != g.target)

    junctions: dict[str, tuple[_FkGroup, _FkGroup]] = {}
    for table in tables:
        pair = _junction_pair(table, [g for g in groups if g.source == table["id"]], incoming)
        if pair is not None:
            junctions[table["id"]] = pair

    fk_columns: dict[str, set[str]] = {}
    for g in groups:
        fk_columns.setdefault(g.source, set()).update(g.columns)

    entities = [_entity(t, fk_columns.get(t["id"], set())) for t in tables if t["id"] not in junctions]

    seen: Counter[str] = Counter()
    relationships: list[dict[str, Any]] = []
    for g in groups:
        if g.source in junctions:
            continue
        unique = _is_unique(by_id[g.source], g.columns)
        relationships.append(
            {
                "id": _unique_id(f"rel:{g.source}>{g.target}:{', '.join(g.columns)}", seen),
                "from": g.source,
                "to": g.target,
                "from_card": "0..1" if unique else "0..*",
                "to_card": "0..1" if _is_nullable(by_id[g.source], g.columns) else "1..1",
                "kind": "one_to_one" if unique else "one_to_many",
                "via": ", ".join(g.columns),
                "junction": None,
                "on_delete": g.on_delete,
                "self_reference": g.source == g.target,
                "inferred": False,
            }
        )
    junction_rows: list[dict[str, Any]] = []
    for table_id, (first, second) in junctions.items():
        junction = by_id[table_id]
        relationships.append(
            {
                "id": _unique_id(f"rel:{first.target}>{second.target}:{junction['name']}", seen),
                "from": first.target,
                "to": second.target,
                "from_card": "0..*",
                "to_card": "0..*",
                "kind": "many_to_many",
                "via": junction["name"],
                "junction": table_id,
                "on_delete": None,
                "self_reference": False,
                "inferred": True,
            }
        )
        junction_rows.append(
            {
                "table": table_id,
                "label": junction["name"],
                "joins": [first.target, second.target],
                "via": [first.columns[0], second.columns[0]],
            }
        )

    return {
        "status": schema.get("status", "ready"),
        "entities": entities,
        "relationships": relationships,
        "junctions": junction_rows,
        "stats": {
            "entities": len(entities),
            "relationships": len(relationships),
            "junctions": len(junction_rows),
            "inferred": sum(1 for r in relationships if r["inferred"]),
        },
    }


def _entity(table: dict[str, Any], fk_cols: set[str]) -> dict[str, Any]:
    columns = sorted(table["columns"], key=lambda c: c.get("order", 0))
    key = [c["name"] for c in columns if c.get("is_pk")]
    return {
        "id": table["id"],
        "label": table["name"],
        "schema": table["schema"],
        "full_name": table["full_name"],
        "kind": table["kind"],
        "key": key,
        # Cột FK đã thể hiện bằng quan hệ nên không lặp thành thuộc tính (đúng cách vẽ ERD khái niệm trong giáo trình).
        "attributes": [c["name"] for c in columns if not c.get("is_pk") and c["name"] not in fk_cols],
    }
