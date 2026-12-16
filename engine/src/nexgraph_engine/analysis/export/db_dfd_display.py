"""Số hiệu, tên người dùng đặt và tác nhân đã tách cho DFD khi xuất Mermaid.

Cùng luật với giao diện (`features/database/lib/dfdDisplay.ts`): tiến trình mức 1 là `1.0, 2.0…` theo thứ tự engine trả,
mức 2 là `<số cha>.1, <số cha>.2…`, kho dữ liệu là `D1, D2…` theo tên bảng của mức 1.
"""
from __future__ import annotations

from typing import Any


def _store_numbers(dfd: dict[str, Any]) -> dict[str, int]:
    tables = [s for s in dfd["stores"] if s["kind"] != "database"]
    ordered = sorted(tables, key=lambda s: (str(s["full_name"]).lower(), str(s["id"])))
    return {s["id"]: i for i, s in enumerate(ordered, start=1)}


def decorate_dfd(
    dfd: dict[str, Any], annotations: list[dict[str, Any]], level1: dict[str, Any]
) -> dict[str, Any]:
    """Trả bản sao của `dfd` có thêm `number` ở tiến trình, `display` ở kho, `name` ở tác nhân; `level1` là DFD mức 1 để đánh số."""
    labels = {a["key"]: a["value"] for a in annotations if a["kind"] == "dfd_label" and a["value"]}
    actors = {a["key"]: a["value"] for a in annotations if a["kind"] == "dfd_actor" and a["value"]}
    level = dfd.get("level", 1)
    parent = dfd.get("parent")
    parent_no = next(
        (i for i, p in enumerate(level1["processes"], start=1) if parent and p["id"] == parent["id"]), None
    )

    processes = []
    for i, proc in enumerate(dfd["processes"], start=1):
        item = {**proc, "label": labels.get(proc["id"]) or proc["label"]}
        if level == 1:
            item["number"] = f"{i}.0"
        elif level == 2 and parent_no is not None:
            item["number"] = f"{parent_no}.{i}"
        processes.append(item)

    numbers = _store_numbers(level1 if level == 2 else dfd)
    stores = [
        {**s, "display": f"D{numbers[s['id']]} | {s['full_name']}"} if s["id"] in numbers else dict(s)
        for s in dfd["stores"]
    ]

    kinds = {e["id"]: e["kind"] for e in dfd["externals"]}
    entries: dict[tuple[str, str], int] = {}
    actor_kind: dict[str, str] = {}
    for entry in dfd["entries"]:
        owner = parent["id"] if level == 2 and parent else entry["to"]
        actor = actors.get(owner) if level != 0 else None
        source = f"actor:{actor}" if actor else entry["from"]
        if actor:
            actor_kind.setdefault(source, kinds.get(entry["from"], "root"))
        entries[(source, entry["to"])] = entries.get((source, entry["to"]), 0) + entry["flows"]
    used = {source for source, _to in entries}
    externals = [
        {**e, "name": labels[e["id"]]} if e["id"] in labels else dict(e) for e in dfd["externals"] if e["id"] in used
    ]
    externals += [
        {"id": key, "kind": kind, "name": key.removeprefix("actor:")} for key, kind in sorted(actor_kind.items())
    ]

    out = {
        **dfd,
        "processes": processes,
        "stores": stores,
        "externals": externals,
        "entries": [{"from": f, "to": t, "flows": n} for (f, t), n in entries.items()],
    }
    if parent and labels.get(parent["id"]):
        out["parent"] = {**parent, "label": labels[parent["id"]]}
    return out
