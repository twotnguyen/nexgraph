"""Từ điển dữ liệu: mỗi bảng với cột, kiểu, NULL, khoá, mặc định, tham chiếu xuôi/ngược và chỉ mục.

Hàm thuần trên hợp đồng `DbSchemaGraph` (kết quả `get_db_schema`, đã lọc `SourcePolicy`). Mô tả bảng và cột chỉ có khi nguồn
có (`///`, `COMMENT ON`) hoặc người dùng tự nhập (`apply_annotations`); không suy đoán nội dung.
"""
from __future__ import annotations

from typing import Any


def _reference(rel: dict[str, Any], table_names: dict[str, str], *, reverse: bool) -> dict[str, Any]:
    """Một đầu của khoá ngoại: xuôi -> bảng/cột đích, ngược -> bảng/cột nguồn đang trỏ tới."""
    if reverse:
        table_id, column = rel["source_table_id"], rel["source_column_name"]
    else:
        table_id, column = rel["target_table_id"], rel["target_column_name"]
    return {
        "table_id": table_id,
        "table": table_names.get(table_id, table_id.removeprefix("db:")),
        "column": column,
        "on_delete": rel.get("on_delete", "NO ACTION"),
    }


def _key_label(column: dict[str, Any], references: dict[str, Any] | None) -> str:
    parts = []
    if column.get("is_pk"):
        parts.append("PK")
    if column.get("is_fk") or references is not None:
        parts.append("FK")
    return ", ".join(parts)


def apply_annotations(schema: dict[str, Any], annotations: list[dict[str, Any]]) -> dict[str, Any]:
    """Bản sao của `DbSchemaGraph` với mô tả người dùng tự nhập phủ lên mô tả từ mã nguồn (dùng khi xuất tài liệu)."""
    by_kind: dict[str, dict[str, str]] = {"table_desc": {}, "column_desc": {}}
    for note in annotations:
        if note.get("kind") in by_kind:
            by_kind[note["kind"]][note["key"]] = note["value"]
    tables = []
    for table in schema.get("tables") or ():
        name = table["full_name"]
        columns = [
            {**c, "description": by_kind["column_desc"].get(f"{name}.{c['name']}") or c.get("description")}
            for c in table["columns"]
        ]
        tables.append({**table, "columns": columns, "description": by_kind["table_desc"].get(name) or table.get("description")})
    return {**schema, "tables": tables}


def build_data_dictionary(schema: dict[str, Any]) -> dict[str, Any]:
    """Dựng hợp đồng `DbDataDictionary` từ hợp đồng `DbSchemaGraph`."""
    enum_values: dict[str, list[str]] = {}
    for enum in schema.get("enums") or ():
        enum_values.setdefault(enum["name"].lower(), list(enum["values"]))
    tables: list[dict[str, Any]] = list(schema.get("tables") or ())
    relations: list[dict[str, Any]] = list(schema.get("relations") or ())
    table_names = {t["id"]: t["name"] for t in tables}

    outgoing: dict[tuple[str, str], dict[str, Any]] = {}
    incoming: dict[str, list[dict[str, Any]]] = {}
    fk_count: dict[str, int] = {}
    for rel in relations:
        src = rel["source_table_id"]
        outgoing.setdefault((src, rel["source_column_name"]), _reference(rel, table_names, reverse=False))
        incoming.setdefault(rel["target_table_id"], []).append(_reference(rel, table_names, reverse=True))
        fk_count[src] = fk_count.get(src, 0) + 1

    entries = []
    for table in tables:
        columns = sorted(table["columns"], key=lambda c: c.get("order", 0))
        rows = []
        for column in columns:
            ref = outgoing.get((table["id"], column["name"]))
            rows.append(
                {
                    "name": column["name"],
                    "data_type": column["data_type"],
                    "nullable": bool(column.get("is_nullable", True)),
                    "default": column.get("default_value"),
                    "default_origin": column.get("default_origin"),
                    "description": column.get("description"),
                    "enum": column.get("enum"),
                    "enum_values": enum_values.get((column.get("enum") or "").lower(), []),
                    "is_pk": bool(column.get("is_pk")),
                    "is_fk": bool(column.get("is_fk")) or ref is not None,
                    "is_unique": bool(column.get("is_unique")),
                    "key": _key_label(column, ref),
                    "references": ref,
                }
            )
        entries.append(
            {
                "id": table["id"],
                "schema": table["schema"],
                "name": table["name"],
                "full_name": table["full_name"],
                "kind": table["kind"],
                "source": table["source"],
                "source_file": table.get("file"),
                "line_start": table.get("line_start"),
                "description": table.get("description"),
                "primary_key": [c["name"] for c in columns if c.get("is_pk")],
                "columns": rows,
                "indexes": [
                    {"name": i["name"], "columns": list(i["columns"]), "is_unique": bool(i["is_unique"])}
                    for i in table.get("indexes") or ()
                ],
                "foreign_key_count": fk_count.get(table["id"], 0),
                "referenced_by": sorted(incoming.get(table["id"], []), key=lambda r: (r["table"], r["column"])),
            }
        )

    return {
        "status": schema.get("status", "ready"),
        "tables": entries,
        "stats": {"tables": len(entries), "columns": sum(len(e["columns"]) for e in entries)},
    }
